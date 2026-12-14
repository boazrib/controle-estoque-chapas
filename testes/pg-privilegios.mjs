// Confere os privilégios do papel do APLICATIVO num PostgreSQL real (modelo de db/postgres/criar-banco-e-usuarios.sql):
// pode SELECT, INSERT e UPDATE; não pode DELETE, TRUNCATE, DROP, ALTER, CREATE nem ler/alterar papéis.
// Toda tentativa roda numa transação desfeita no fim (ROLLBACK): nada fica gravado.
// Recusa rodar se o usuário conectado for dono do banco, superusuário, ou se o banco não terminar em _teste.
// Uso: . scripts\pg-dev\env.ps1 -papel estoque_chapas_teste_app -banco estoque_chapas_e2e_teste
//      node --import ./testes/resolver-ts.mjs testes/pg-privilegios.mjs
import pg from 'pg';
import { destinoSeguro } from '../scripts/pg/conexao.mjs';
import { ok, igual, teste, resultadosDosTestes } from './apoio.mjs';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: 'estoque-chapas-teste-privilegios' });
await c.connect();
const info = (await c.query(`SELECT current_database() banco, current_user usuario, r.rolsuper, r.rolcreaterole, r.rolcreatedb,
  pg_get_userbyid(d.datdba) dono FROM pg_roles r, pg_database d WHERE r.rolname=current_user AND d.datname=current_database()`)).rows[0];
console.log('destino:', destinoSeguro(), '|', JSON.stringify(info));
if (!/_teste$/.test(info.banco) || info.usuario === info.dono || info.rolsuper) { await c.end(); throw Error('Recusado: use o papel do app num banco *_teste.'); }

async function tentar(sql, params = []) {
  await c.query('BEGIN');
  try { await c.query(sql, params); return null; } catch (e) { return e; } finally { await c.query('ROLLBACK'); }
}
const negado = (e) => e?.code === '42501' || /must be owner|permission denied/i.test(e?.message ?? '');

await teste('Privilégios: papel do app sem atributos administrativos', async () => {
  igual([info.rolsuper, info.rolcreaterole, info.rolcreatedb], [false, false, false], 'não é superusuário, não cria papéis nem bancos');
});
await teste('Privilégios: SELECT, INSERT e UPDATE permitidos (desfeitos)', async () => {
  for (const t of ['lots', 'items', 'reservations', 'returns', 'events', 'catalog_clients', 'catalog_materials', 'catalog_alloys', 'catalog_thicknesses'])
    igual(await tentar(`SELECT count(*) FROM ${t}`), null, 'SELECT ' + t);
  igual(await tentar("INSERT INTO lots(id,client,owner,nf,nf_item,report,arrived,initial_qty,created) VALUES('PRIV','x','company','x','1','x','2026-10-25',1,'2026-10-25')"), null, 'INSERT lots');
  igual(await tentar("UPDATE items SET location=location WHERE id=(SELECT id FROM items LIMIT 1)"), null, 'UPDATE items');
});
await teste('Privilégios: operações destrutivas e de esquema negadas', async () => {
  for (const sql of ['DELETE FROM events', 'DELETE FROM items', 'TRUNCATE lots CASCADE', 'DROP TABLE events', 'ALTER TABLE items ADD COLUMN x int',
    'ALTER TABLE items DROP CONSTRAINT valid_quantities', 'CREATE TABLE intrusa(x int)', 'CREATE SCHEMA intruso', 'CREATE INDEX ix_intruso ON items(kind)',
    'CREATE ROLE intruso']) {
    const e = await tentar(sql);
    ok(e && negado(e), 'negado: ' + sql, e?.message ?? 'PERMITIDO');
  }
});
await teste('Privilégios: tabela por tabela, só SELECT/INSERT/UPDATE (sem DELETE, TRUNCATE, REFERENCES, TRIGGER nem GRANT)', async () => {
  const r = (await c.query(`SELECT c.relname,
      has_table_privilege(current_user, c.oid, 'SELECT') s, has_table_privilege(current_user, c.oid, 'INSERT') i, has_table_privilege(current_user, c.oid, 'UPDATE') u,
      has_table_privilege(current_user, c.oid, 'DELETE') d, has_table_privilege(current_user, c.oid, 'TRUNCATE') t,
      has_table_privilege(current_user, c.oid, 'REFERENCES') rf, has_table_privilege(current_user, c.oid, 'TRIGGER') tg,
      has_table_privilege(current_user, c.oid, 'SELECT WITH GRANT OPTION') g
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1`)).rows;
  ok(r.length === 11, '11 tabelas no schema public (com item_changes, migração 0003)', r.map(x => x.relname));
  for (const x of r) igual([x.s, x.i, x.u, x.d, x.t, x.rf, x.tg, x.g], [true, true, true, false, false, false, false, false], 'privilégios em ' + x.relname);
  igual((await c.query("SELECT has_schema_privilege(current_user, 'public', 'CREATE') c")).rows[0].c, false, 'sem CREATE no schema public');
});
await teste('Privilégios: histórico de movimentações só de inclusão, mesmo para o papel do app', async () => {
  const e1 = await tentar("UPDATE events SET actor='outra pessoa' WHERE id=(SELECT id FROM events LIMIT 1)");
  ok(e1 && e1.code === '42501' && /não pode ser alterado/.test(e1.message), 'UPDATE em events recusado pelo gatilho (o papel tem UPDATE na tabela)', e1?.message ?? 'PERMITIDO');
  const e2 = await tentar('ALTER TABLE events DISABLE TRIGGER events_somente_inclusao');
  ok(e2 && negado(e2), 'o papel do app não consegue desligar o gatilho', e2?.message ?? 'PERMITIDO');
  igual(await tentar("INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES('PRIV-EV','priv-'||gen_random_uuid(),'','t','d','a','2026-10-25')"), null, 'INSERT em events continua permitido (desfeito)');
});
await teste('Privilégios: histórico de edições (item_changes) só de inclusão, mesmo para o papel do app', async () => {
  // Uma linha inserida e as tentativas de alterá-la na MESMA transação, desfeita no fim (nada fica gravado).
  const insere = "INSERT INTO item_changes(id,operation_id,item_id,lot_id,field,scope,old_value,new_value,kind,affects_label,reason,actor,created) "
    + "SELECT 'PRIV-IC','priv-'||gen_random_uuid(),i.id,i.lot_id,'location','item','A-01','A-02','edicao',1,NULL,'priv','2026-10-28' FROM items i LIMIT 1";
  for (const [sql, nome] of [["UPDATE item_changes SET actor='outra pessoa' WHERE id='PRIV-IC'", 'UPDATE'], ["DELETE FROM item_changes WHERE id='PRIV-IC'", 'DELETE'], ['TRUNCATE item_changes', 'TRUNCATE']]) {
    await c.query('BEGIN');
    let e = null;
    try { const n = (await c.query(insere)).rowCount; ok(n === 1, 'INSERT em item_changes permitido (desfeito)'); await c.query(sql); } catch (x) { e = x; } finally { await c.query('ROLLBACK'); }
    // UPDATE: o papel tem o privilégio (modelo do app), quem recusa é o gatilho. DELETE e TRUNCATE: já faltam ao papel
    // (permission denied); o gatilho é a segunda barreira, para qualquer outro papel.
    ok(e && e.code === '42501' && (nome === 'UPDATE' ? /não pode ser alterado/.test(e.message) : /permission denied|não pode ser alterado/.test(e.message)),
      `${nome} em item_changes recusado`, e?.message ?? 'PERMITIDO');
  }
  const e2 = await tentar('ALTER TABLE item_changes DISABLE TRIGGER item_changes_somente_inclusao');
  ok(e2 && negado(e2), 'o papel do app não consegue desligar o gatilho de item_changes', e2?.message ?? 'PERMITIDO');
});
await teste('Privilégios: limites da sessão do app vindos do papel', async () => {
  const r = (await c.query("SELECT current_setting('statement_timeout') st, current_setting('idle_in_transaction_session_timeout') idle")).rows[0];
  igual(r, { st: '15s', idle: '30s' }, 'statement_timeout e idle_in_transaction_session_timeout');
});
await c.end();
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nPrivilégios: ${res.length - f.length}/${res.length} testes aprovados.`);
process.exitCode = f.length ? 1 : 0;
