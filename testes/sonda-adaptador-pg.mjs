// Diagnóstico: o adaptador real do app (pg.Pool) contra PGlite-socket em memória (porta 5435), sem Next.
// Repete o cenário "mesmo operationId 3× simultâneo" e variações para isolar a causa.
// Uso: node --import ./testes/resolver-ts.mjs testes/sonda-adaptador-pg.mjs
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import pg from 'pg';
import { aplicarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { copiaDescartavel, novoPglite, LINHA_BASE, USUARIO } from './apoio.mjs';

// SONDA_PORTA_EXTERNA=5433: usa um servidor PGlite já rodando em OUTRO processo (testes/servidor-pglite.mjs).
const externa = process.env.SONDA_PORTA_EXTERNA;
let srv = { stop: async () => {} };
if (!externa) {
  const banco = await novoPglite();
  await aplicarMigracoes(banco.q, () => {});
  await migrar(banco.q, copiaDescartavel(LINHA_BASE, 'sonda-adaptador.sqlite').caminho, { log: () => {} });
  srv = new PGLiteSocketServer({ db: banco.db, port: 5435, host: '127.0.0.1', maxConnections: 1 }); await srv.start();
}
const porta = externa || 5435;
process.on('uncaughtException', e => console.log('   !!! uncaughtException:', e.message));
process.env.ESTOQUE_CHAPAS_DB = 'postgres'; process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${porta}/postgres`; process.env.ESTOQUE_CHAPAS_PG_POOL_MAX = '1';
const { database } = await import('../lib/db/index.ts');
const { applyOperation } = await import('../app/api/inventory/service.ts');
const d = database();
const cat = { clientId: 'CLIENT_EMPRESA', materialId: 'MAT_CARBON', alloyId: (await d.prepare("SELECT id FROM catalog_alloys WHERE material_id='MAT_CARBON'").first()).id, thicknessId: (await d.prepare('SELECT id FROM catalog_thicknesses').first()).id };
const run = (a, c, op = 'sonda-' + Math.random()) => applyOperation(d, USUARIO, { ...c, action: a, operationId: op }).then(r => 'ok' + (r.repeated ? ' (repetida)' : ''), e => 'erro: ' + e.message.slice(0, 90));
const r = await run('entry', { ...cat, nf: 'S', nfItem: '1', report: 'S', arrived: '2026-10-25', location: 'A-12', destination: 'store', quantity: 5, width: 500, height: 500, points: [] });
const itemId = (await d.prepare("SELECT id FROM items ORDER BY created DESC LIMIT 1").first()).id;
console.log('entrada:', r);

console.log('1) violação UNIQUE no ÚLTIMO comando de um lote, sem concorrência:');
const ev = (await d.prepare('SELECT operation_id FROM events LIMIT 1').first()).operation_id;
console.log('   ', await d.batch([d.prepare('UPDATE items SET reserved=reserved+1 WHERE id=?').bind(itemId),
  d.prepare("INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES('X1',?,'','t','d','a','x')").bind(ev)]).then(() => 'ok', e => 'erro: ' + e.message.slice(0, 80)));
console.log('    depois:', await d.prepare('SELECT reserved FROM items WHERE id=?').bind(itemId).first().then(x => 'reserved=' + x.reserved, e => 'erro: ' + e.message));
await new Promise(r => setTimeout(r, 500));

console.log('2) mesmo operationId 3× simultâneo (cenário do erro):');
const op = 'sonda-mesmo-' + Math.random();
console.log('   ', await Promise.all([0, 1, 2].map(() => run('reserve', { itemId, quantity: 1, plan: 'SONDA-C', destination: 'store' }, op))));
await new Promise(r => setTimeout(r, 1000));
console.log('    depois:', await d.prepare('SELECT reserved FROM items WHERE id=?').bind(itemId).first().then(x => 'reserved=' + x.reserved, e => 'erro: ' + e.message));
console.log('3) cenário 2 repetido 30× com atrasos aleatórios entre as chamadas:');
const contagem = {};
for (let k = 0; k < 30; k++) {
  const o = 'sonda-rep-' + k + '-' + Math.random();
  const rs = await Promise.all([0, 1, 2].map(i => new Promise(r => setTimeout(r, Math.random() * 3 * i)).then(() => run('reserve', { itemId, quantity: 1, plan: 'SONDA-R' + k, destination: 'store' }, o))));
  for (const x of rs) { const chave = x.replace(/[A-F0-9]{32}/g, '<id>').slice(0, 70); contagem[chave] = (contagem[chave] || 0) + 1; }
  await run('cancel_reservation', { reservationId: (await d.prepare('SELECT id FROM reservations WHERE plan=?').bind('SONDA-R' + k).first())?.id ?? '' });
}
console.log('   ', contagem);
console.log('    depois:', await d.prepare('SELECT reserved FROM items WHERE id=?').bind(itemId).first().then(x => 'reserved=' + x.reserved, e => 'erro: ' + e.message));
await srv.stop(); process.exit(0);
