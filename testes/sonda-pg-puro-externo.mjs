// Diagnóstico mínimo, sem código do Estoque de Chapas: pg puro contra o PGlite-socket de OUTRO processo (porta 5433).
// BEGIN; UPDATE; INSERT duplicado (erro 23505); ROLLBACK; SELECT — num PostgreSQL real isso é rotina.
import pg from 'pg';
process.on('uncaughtException', e => console.log('!!! uncaughtException:', e.message));
const c = new pg.Client({ connectionString: 'postgresql://postgres@127.0.0.1:5433/postgres' });
c.on('error', e => console.log('!!! client error:', e.message));
await c.connect();
const id = (await c.query('SELECT id FROM items LIMIT 1')).rows[0].id, op = (await c.query('SELECT operation_id FROM events LIMIT 1')).rows[0].operation_id;
const passo = async (nome, sql, p) => { try { const r = await c.query(sql, p); console.log('ok  ', nome, r.rows?.[0] ?? ''); } catch (e) { console.log('erro', nome, '→', e.message.slice(0, 80)); } };
await passo('BEGIN', 'BEGIN');
await passo('UPDATE', 'UPDATE items SET location=location WHERE id=$1', [id]);
await passo('INSERT duplicado (esperado: erro 23505)', "INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES('X9',$1,'','t','d','a','x')", [op]);
await passo('ROLLBACK', 'ROLLBACK');
await passo('SELECT depois', 'SELECT count(*)::int AS n FROM items');
await passo('SELECT parametrizado depois', 'SELECT id FROM items WHERE id=$1', [id]);
await new Promise(r => setTimeout(r, 1000));
await c.end().catch(e => console.log('end:', e.message));
