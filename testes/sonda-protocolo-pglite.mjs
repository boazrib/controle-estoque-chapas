// Sonda: qual padrão de erro desincroniza pg <-> pglite-socket? Banco em memória, porta 5434, descartável.
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import pg from 'pg';
const db = new PGlite(); await db.waitReady;
await db.exec('CREATE TABLE t (id text PRIMARY KEY, n int CHECK (n >= 0))');
const srv = new PGLiteSocketServer({ db, port: 5434, host: '127.0.0.1', maxConnections: 1 }); await srv.start();
process.on('uncaughtException', e => { console.log('   !!! uncaughtException:', e.message); });
const pool = new pg.Pool({ connectionString: 'postgresql://postgres@127.0.0.1:5434/postgres', max: 1,
  ...(process.argv[2] === 'app' ? { application_name: 'estoque-chapas', statement_timeout: 15000, idle_in_transaction_session_timeout: 30000 } : {}) });
pool.on('error', e => console.log('   !!! pool error:', e.message));
const passo = async (nome, fn) => { try { await fn(); console.log('ok  ', nome); } catch (e) { console.log('erro', nome, '→', e.message); } await new Promise(r => setTimeout(r, 200)); };
await passo('insert simples', () => pool.query('INSERT INTO t VALUES ($1,$2)', ['a', 1]));
await passo('select depois', () => pool.query('SELECT * FROM t WHERE id=$1', ['a']));
await passo('erro UNIQUE fora de transação (parametrizado)', () => pool.query('INSERT INTO t VALUES ($1,$2)', ['a', 1]));
await passo('select depois do erro', () => pool.query('SELECT count(*) FROM t'));
await passo('erro UNIQUE sem parâmetros (simple query)', () => pool.query("INSERT INTO t VALUES ('a',1)"));
await passo('select depois', () => pool.query('SELECT count(*) FROM t'));
await passo('transação com erro + ROLLBACK', async () => {
  const c = await pool.connect();
  try { await c.query('BEGIN'); await c.query('UPDATE t SET n=n+1 WHERE id=$1', ['a']); await c.query('INSERT INTO t VALUES ($1,$2)', ['a', 1]); }
  catch (e) { console.log('     (erro esperado:', e.code, ')'); await c.query('ROLLBACK'); } finally { c.release(); }
});
await passo('select depois da transação', async () => { const r = await pool.query('SELECT n FROM t WHERE id=$1', ['a']); console.log('     n =', r.rows[0].n, '(esperado 1)'); });
await passo('erro CHECK parametrizado', () => pool.query('UPDATE t SET n=$1 WHERE id=$2', [-1, 'a']));
await passo('select final', () => pool.query('SELECT 1'));
await passo('20 consultas paralelas + 3 transações com erro disputando 1 conexão', async () => {
  const tx = async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('UPDATE t SET n=n+1 WHERE id=$1', ['a']); await c.query('INSERT INTO t VALUES ($1,$2)', ['a', 1]); await c.query('COMMIT'); } catch { await c.query('ROLLBACK'); } finally { c.release(); } };
  await Promise.all([...Array.from({ length: 20 }, (_, i) => pool.query('SELECT * FROM t WHERE id=$1', ['a' + i])), tx(), tx(), tx()]);
});
await passo('espera 1,5 s (mensagens atrasadas?)', () => new Promise(r => setTimeout(r, 1500)));
await passo('select final 2', () => pool.query('SELECT 1'));
srv.on?.('connection', () => console.log('     [servidor] nova conexão'));
const pool2 = new pg.Pool({ connectionString: 'postgresql://postgres@127.0.0.1:5434/postgres', max: 1 });
pool2.on('error', e => console.log('   !!! pool2 error:', e.message));
await passo('DOIS pools (2 conexões) com transações simultâneas', async () => {
  const tx = (p) => async () => { const c = await p.connect(); try { await c.query('BEGIN'); await c.query('UPDATE t SET n=n+1 WHERE id=$1', ['a']); await new Promise(r => setTimeout(r, 20)); await c.query('INSERT INTO t VALUES ($1,$2)', ['a', 1]); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } };
  const r = await Promise.allSettled([tx(pool)(), tx(pool2)(), pool.query('SELECT 1'), pool2.query('SELECT 1')]);
  console.log('     resultados:', r.map(x => x.status + (x.reason ? ':' + x.reason.message.slice(0, 60) : '')).join(' | '));
});
await passo('espera 1,5 s', () => new Promise(r => setTimeout(r, 1500)));
await pool2.end().catch(() => {});
await pool.end(); await srv.stop(); await db.close();
