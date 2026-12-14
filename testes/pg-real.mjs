// Testes contra um PostgreSQL REAL de testes (ex.: banco estoque_chapas_teste). Cria um SCHEMA novo e exclusivo
// (ec_teste_<data>), faz tudo dentro dele e, no fim, apaga SÓ esse schema (use --manter para conservar).
// Travas: exige ESTOQUE_CHAPAS_PG_TESTE=confirmo e um banco cujo nome termina em "_teste"; nunca toca outros schemas.
// Uso:
//   $env:DATABASE_URL = 'postgresql://estoque_chapas_teste_app:<senha>@127.0.0.1:5432/estoque_chapas_teste'
//   $env:ESTOQUE_CHAPAS_PG_TESTE = 'confirmo'
//   node --import ./testes/resolver-ts.mjs testes/pg-real.mjs [--manter]
// Diferente do PGlite, aqui há várias sessões: as operações simultâneas competem por bloqueios de linha reais.
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createPgDatabase, executorFor } from '../lib/db/postgres.ts';
import { dePg, destinoSeguro } from '../scripts/pg/conexao.mjs';
import { aplicarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { LINHA_BASE, SAIDA, copiaDescartavel, igual, ok, resultadosDosTestes, sha256, teste } from './apoio.mjs';
import { suiteConcorrencia, suiteOperacoes, suiteRollback, catalogos, entrada, reservar, op, semViolacoes } from './executar-testes.mjs';

if (process.env.ESTOQUE_CHAPAS_PG_TESTE !== 'confirmo') throw Error('Defina ESTOQUE_CHAPAS_PG_TESTE=confirmo (este teste GRAVA no banco de testes).');
if (!process.env.DATABASE_URL && !process.env.PGHOST) throw Error('Defina DATABASE_URL do banco de TESTES.');
const schema = 'ec_teste_' + new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const manter = process.argv.includes('--manter');
const conexao = { connectionString: process.env.DATABASE_URL || undefined, options: `-c search_path=${schema}`, application_name: 'estoque-chapas-teste' };
mkdirSync(SAIDA, { recursive: true });
console.log('destino:', destinoSeguro(), '| schema:', schema);

const admin = new pg.Client(conexao);
await admin.connect();
const info = (await admin.query("SELECT current_database() AS banco, current_user AS usuario, version() AS versao, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superusuario")).rows[0];
console.log(`banco ${info.banco} | usuário ${info.usuario} | superusuário: ${info.superusuario} | ${info.versao.split(',')[0]}`);
if (!/_teste$/.test(info.banco)) { await admin.end(); throw Error(`Recusado: o banco "${info.banco}" não termina em _teste.`); }
if (info.superusuario) console.log('AVISO: o usuário é superusuário. Para produção, use um usuário restrito.');
await admin.query(`CREATE SCHEMA ${schema}`);
let criado = true;
const pool = new pg.Pool({ ...conexao, max: 10 });
pool.on('error', e => console.error('pool:', e.message));
const app = createPgDatabase(executorFor(() => pool));
const relatorio = { schema, banco: info.banco, usuario: info.usuario, superusuario: info.superusuario, versao: info.versao };

try {
  const q = dePg(admin);
  await teste('PG real: migrações de esquema', async () => {
    await aplicarMigracoes(q, () => {});
    igual((await aplicarMigracoes(q, () => {})).length, 0, 'segunda aplicação não faz nada');
  });
  const copia = copiaDescartavel(LINHA_BASE, 'base-pg-real.sqlite');
  await teste('PG real: migração de dados + idempotência', async () => {
    const r1 = await migrar(q, copia.caminho, { log: () => {} });
    ok(r1.resultado.startsWith('APROVADA'), r1.resultado, r1.divergencias);
    const r2 = await migrar(q, copia.caminho, { log: () => {} });
    ok(r2.resultado.startsWith('APROVADA'), r2.resultado, r2.divergencias);
    igual(Object.values(r2.inseridas).reduce((a, b) => a + b, 0), 0, 'segunda execução: 0 inseridas');
    relatorio.migracao = r1.origem_resumo;
  });
  await suiteOperacoes('PG real', app);
  await suiteRollback('PG real', app);
  relatorio.concorrencia = await suiteConcorrencia('PG real', app);

  await teste('PG real: operações esperam bloqueio de linha de outra sessão e terminam corretas', async () => {
    const cat = await catalogos(app), id = await entrada(app, cat, 3);
    const trava = await pool.connect();
    try {
      await trava.query('BEGIN');
      await trava.query('SELECT id FROM items WHERE id=$1 FOR UPDATE', [id]);           // outra sessão segura a linha
      const t0 = Date.now();
      const pend = Promise.allSettled(Array.from({ length: 5 }, (_, k) => op(app, 'reserve', { itemId: id, quantity: 1, plan: 'TRAVA-' + k, destination: 'store' })));
      await new Promise(r => setTimeout(r, 400));
      await trava.query('COMMIT');
      const r = await pend;
      ok(Date.now() - t0 >= 400, 'as reservas esperaram o bloqueio');
      igual(r.filter(x => x.status === 'fulfilled').length, 3, '3 aceitas para 3 chapas');
    } finally { trava.release(); }
    await semViolacoes(app, 'após bloqueio');
  });
  await teste('PG real: 30 cortes duplos com 10 conexões em paralelo', async () => {
    const cat = await catalogos(app), id = await entrada(app, cat, 30);
    const reservas = [];
    for (let k = 0; k < 30; k++) reservas.push(await reservar(app, id, 1, 'PAR-' + k));
    const r = await Promise.allSettled(reservas.flatMap(R => [0, 1].map(() => op(app, 'cut', { reservationId: R.id, confirmedBy: 'X' }))));
    igual(r.filter(x => x.status === 'fulfilled').length, 30, 'exatamente 30 cortes aceitos');
    await semViolacoes(app, 'após cortes paralelos');
  });
} finally {
  await pool.end().catch(() => {});
  if (criado && !manter) { await admin.query(`DROP SCHEMA ${schema} CASCADE`); console.log('schema de teste removido:', schema); }
  await admin.end();
}
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
relatorio.testes = res.map(r => ({ nome: r.nome, ok: !r.falha, verificacoes: r.verificacoes, falha: r.falha?.split('\n')[0] }));
writeFileSync(path.join(SAIDA, 'relatorio-pg-real.json'), JSON.stringify(relatorio, null, 2));
console.log(`\nPG real: ${res.length - f.length}/${res.length} testes aprovados. Relatório: ${path.join(SAIDA, 'relatorio-pg-real.json')}`);
console.log('linha de base intacta:', sha256(LINHA_BASE) === '2862013A77D08ECBAB42A7DEDD26DC532ED88D63120D672C51AE75894C0D8010');
process.exitCode = f.length ? 1 : 0;
