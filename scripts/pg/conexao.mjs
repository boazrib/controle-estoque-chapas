// Conexões usadas pelos scripts de migração. Interface comum: query(sql, params) -> {rows, rowCount},
// exec(sql) para vários comandos sem parâmetros, transaction(fn) com BEGIN/COMMIT/ROLLBACK.
// Credenciais só por variáveis de ambiente (DATABASE_URL ou PGHOST/PGUSER/PGPASSWORD/PGDATABASE); nunca são impressas.

export function dePg(client) {
  const q = {
    async query(sql, params = []) { const r = await client.query(sql, params); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; },
    async exec(sql) { await client.query(sql); },
    async transaction(fn) {
      await client.query('BEGIN');
      try { const r = await fn(q); await client.query('COMMIT'); return r; }
      catch (e) { try { await client.query('ROLLBACK'); } catch {} throw e; }
    },
  };
  return q;
}

// PGlite (PostgreSQL em WASM): só para testes locais. Uma sessão; o mutex impede que uma consulta de fora
// entre no meio de uma transação.
export function dePglite(db) {
  let fila = Promise.resolve();
  const exclusivo = (fn) => { const r = fila.then(fn, fn); fila = r.then(() => {}, () => {}); return r; };
  const direto = (alvo) => ({
    async query(sql, params = []) { const r = await alvo.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows ?? 0 }; },
    async exec(sql) { await alvo.exec(sql); },
  });
  const base = direto(db);
  return {
    query: (sql, params) => exclusivo(() => base.query(sql, params)),
    exec: (sql) => exclusivo(() => base.exec(sql)),
    transaction: (fn) => exclusivo(() => db.transaction(async (tx) => {
      const t = direto(tx);
      return fn({ ...t, transaction: () => { throw Error('Transação aninhada não suportada.'); } });
    })),
  };
}

// Descrição segura do destino (sem senha) para relatórios.
export function destinoSeguro() {
  const url = process.env.DATABASE_URL;
  if (url) { try { const u = new URL(url); return `${u.protocol}//${u.username ? u.username + '@' : ''}${u.host}${u.pathname}`; } catch { return '(DATABASE_URL inválida)'; } }
  return `postgresql://${process.env.PGUSER ?? ''}@${process.env.PGHOST ?? ''}:${process.env.PGPORT ?? 5432}/${process.env.PGDATABASE ?? ''}`;
}

export async function abrirPg() {
  if (!process.env.DATABASE_URL && !process.env.PGHOST) throw Error('Defina DATABASE_URL (ou PGHOST, PGUSER, PGPASSWORD, PGDATABASE).');
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL || undefined, application_name: 'estoque-chapas-migracao' });
  await client.connect();
  return { q: dePg(client), fechar: () => client.end() };
}
