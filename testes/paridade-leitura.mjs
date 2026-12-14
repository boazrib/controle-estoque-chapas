// Paridade de LEITURA: a API (readInventory) devolve exatamente os mesmos dados — valores e tipos — lendo uma
// CÓPIA do SQLite de origem e o PostgreSQL migrado. Só leitura nos dois lados (SQLite aberto readOnly; PostgreSQL
// numa transação READ ONLY). Recusa caminhos protegidos (mesma trava da migração).
// Uso: . scripts\pg-dev\env.ps1 -papel estoque_chapas_app -banco estoque_chapas
//      node --import ./testes/resolver-ts.mjs testes/paridade-leitura.mjs --origem <cópia.sqlite>
import pg from 'pg';
import { DatabaseSync } from 'node:sqlite';
import { readInventory } from '../app/api/inventory/service.ts';
import { createPgDatabase, executorFor } from '../lib/db/postgres.ts';
import { sqliteDatabaseForTests } from '../lib/db/index.ts';
import { destinoSeguro } from '../scripts/pg/conexao.mjs';
import { verificarCaminhoOrigem } from '../scripts/pg/migrar-dados.mjs';
import { igual, invariantes, ok, ordenar, pesoFisico, resultadosDosTestes, sha256, teste } from './apoio.mjs';

const a = process.argv, origem = a[a.indexOf('--origem') + 1];
if (!a.includes('--origem') || !origem) throw Error('Informe --origem <cópia.sqlite>.');
verificarCaminhoOrigem(origem);
const h0 = sha256(origem);
const conn = new DatabaseSync(origem, { readOnly: true });
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, application_name: 'estoque-chapas-paridade' });
console.log('origem:', origem, '| destino:', destinoSeguro());
try {
  const sq = await readInventory(sqliteDatabaseForTests(conn));
  const pgd = await readInventory(createPgDatabase(executorFor(() => pool)));
  for (const k of Object.keys(sq)) await teste(`Paridade: ${k} (${sq[k].length} linhas)`, async () => {
    igual(pgd[k].length, sq[k].length, 'mesma quantidade');
    igual(ordenar(pgd[k]), ordenar(sq[k]), 'mesmos valores e tipos, linha a linha');
    igual(pgd[k].map(r => r.created), sq[k].map(r => r.created), 'mesma ordem (created DESC)');
    for (const r of pgd[k]) for (const [c, v] of Object.entries(r)) {
      const o = sq[k].find(x => x.id === r.id)?.[c];
      if (typeof v !== typeof o) ok(false, `tipo diferente em ${k}.${c} (${r.id})`, `${typeof v} × ${typeof o}`);
    }
  });
  await teste('Paridade: indicadores da tela e invariantes', async () => {
    ok(Math.abs(pesoFisico(pgd) - pesoFisico(sq)) < 1e-9, 'peso físico igual', [pesoFisico(pgd), pesoFisico(sq)]);
    igual(invariantes(pgd), invariantes(sq), 'mesmas violações de invariantes (esperado: nenhuma)');
    igual(invariantes(pgd), [], 'nenhuma violação no PostgreSQL');
  });
} finally { conn.close(); await pool.end(); }
await teste('Paridade: origem intacta', async () => igual(sha256(origem), h0, 'SHA-256 da cópia de origem'));
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nParidade de leitura: ${res.length - f.length}/${res.length} testes aprovados.`);
process.exitCode = f.length ? 1 : 0;
