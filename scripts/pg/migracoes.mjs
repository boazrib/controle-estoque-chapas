// Aplica os arquivos db/postgres/migrations/NNNN_*.sql em ordem, uma vez cada, registrando versão e SHA-256
// em schema_migrations. Idempotente: migração já aplicada com o mesmo conteúdo é pulada; conteúdo diferente
// do registrado interrompe (o arquivo foi alterado depois de aplicado).
// Uso direto: node scripts/pg/migracoes.mjs   (conexão por DATABASE_URL / PG*)
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { abrirPg, destinoSeguro } from './conexao.mjs';

export const PASTA_MIGRACOES = fileURLToPath(new URL('../../db/postgres/migrations/', import.meta.url));

export function listarMigracoes() {
  return readdirSync(PASTA_MIGRACOES).filter(f => /^\d{4}_[\w-]+\.sql$/.test(f)).sort().map(f => {
    const sql = readFileSync(path.join(PASTA_MIGRACOES, f), 'utf8');
    return { versao: f.slice(0, 4), arquivo: f, sql, sha256: createHash('sha256').update(sql).digest('hex').toUpperCase() };
  });
}

export async function aplicarMigracoes(q, log = console.log) {
  await q.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, file text NOT NULL, sha256 text NOT NULL, applied_at text NOT NULL)');
  const aplicadas = [];
  for (const m of listarMigracoes()) {
    const feito = await q.transaction(async (t) => {
      // Trava exclusiva: dois processos de migração simultâneos não aplicam a mesma versão.
      await t.query('LOCK TABLE schema_migrations IN EXCLUSIVE MODE');
      const atual = (await t.query('SELECT sha256 FROM schema_migrations WHERE version=$1', [m.versao])).rows[0];
      if (atual) {
        if (atual.sha256 !== m.sha256) throw Error(`Migração ${m.arquivo} já aplicada com outro conteúdo (${atual.sha256} ≠ ${m.sha256}).`);
        return false;
      }
      await t.exec(m.sql);
      await t.query('INSERT INTO schema_migrations(version,file,sha256,applied_at) VALUES($1,$2,$3,$4)', [m.versao, m.arquivo, m.sha256, new Date().toISOString()]);
      return true;
    });
    log(`${feito ? 'APLICADA ' : 'já existia'} ${m.arquivo} ${m.sha256.slice(0, 16)}`);
    if (feito) aplicadas.push(m.arquivo);
  }
  return aplicadas;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { q, fechar } = await abrirPg();
  try { console.log('destino:', destinoSeguro()); await aplicarMigracoes(q); } finally { await fechar(); }
}
