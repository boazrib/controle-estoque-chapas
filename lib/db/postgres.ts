// Camada de banco PostgreSQL — Fase 2B da migração.
// Oferece a mesma API usada pelo sistema (prepare/bind/expect/first/all e batch), agora sobre PostgreSQL.
// batch() é uma transação real: BEGIN, comandos em ordem, COMMIT; qualquer erro (ou um expect() não
// atendido) faz ROLLBACK de tudo. Conexão só por variáveis de ambiente (DATABASE_URL ou PG*), nunca no código.
import pg from 'pg';
import type {Pool, PoolClient} from 'pg';

type Value = null | number | string;
type Row = Record<string, any>;
// Executor mínimo: o app usa o pg.Pool; os testes automatizados podem passar outro (ex.: PGlite).
export type PgExecutor = {
  query(sql: string, params: Value[]): Promise<{rows: Row[]; rowCount: number}>;
  transaction<T>(fn: (query: PgExecutor['query']) => Promise<T>): Promise<T>;
};

// Converte os "?" do SQL existente em $1, $2… (ignora "?" dentro de 'texto' e "identificadores").
export function toPositional(sql: string): string {
  let out = '', n = 0, quote: string | null = null;
  for (const ch of sql) {
    if (quote) { if (ch === quote) quote = null; out += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    out += ch === '?' ? '$' + ++n : ch;
  }
  return out;
}

// Mantém o formato que route.ts reconhece: violações de restrição (SQLSTATE classe 23) terminam em ": CONSTRAINT".
function pgError(e: any): Error {
  const msg = String(e?.message ?? e);
  if (typeof e?.code === 'string' && e.code.startsWith('23') && !msg.includes('CONSTRAINT'))
    return new Error(`${msg}${e.constraint ? ' (' + e.constraint + ')' : ''}: CONSTRAINT`, {cause: e});
  return e instanceof Error ? e : new Error(msg);
}
const RETRYABLE = new Set(['40P01', '40001']);   // deadlock / falha de serialização: a transação inteira pode ser repetida

// Como no D1, booleanos viram 1/0; undefined continua sendo erro.
const bindable = (v: any): Value => {
  if (v === undefined) throw Error('Valor indefinido no comando SQL.');
  return typeof v === 'boolean' ? (v ? 1 : 0) : v;
};

export class PgStatement {
  readonly executor: PgExecutor; readonly sql: string; readonly args: Value[]; readonly expected?: number;
  constructor(executor: PgExecutor, sql: string, args: Value[] = [], expected?: number) {
    this.executor = executor; this.sql = sql; this.args = args; this.expected = expected;
  }
  bind(...args: any[]) { return new PgStatement(this.executor, this.sql, args.map(bindable), this.expected); }
  // Dentro de batch(): exige que o comando altere exatamente n linhas; senão a transação inteira é desfeita.
  expect(n: number) { return new PgStatement(this.executor, this.sql, this.args, n); }
  async first() {
    try { return (await this.executor.query(toPositional(this.sql), this.args)).rows[0] ?? null; } catch (e) { throw pgError(e); }
  }
  async all() {
    try { return {results: (await this.executor.query(toPositional(this.sql), this.args)).rows}; } catch (e) { throw pgError(e); }
  }
}

export function createPgDatabase(executor: PgExecutor) {
  async function batch(statements: PgStatement[]) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await executor.transaction(async query => {
          const results = [];
          for (const s of statements) {
            const r = await query(toPositional(s.sql), s.args);
            if (s.expected !== undefined && r.rowCount !== s.expected)
              throw new Error(`Registro alterado por outra operação (esperado ${s.expected}, alterado ${r.rowCount}): CONSTRAINT`);
            results.push({results: [], success: true, meta: {changes: r.rowCount}});
          }
          return results;
        });
      } catch (e: any) {
        if (attempt < 3 && RETRYABLE.has(e?.code)) continue;
        throw pgError(e);
      }
    }
  }
  // Várias leituras num único retrato do banco (uma conexão, REPEATABLE READ READ ONLY): uma gravação
  // concluída no meio nunca aparece pela metade (ex.: reserva já cortada com o item ainda reservado).
  async function snapshot(statements: PgStatement[]) {
    try {
      return await executor.transaction(async query => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY', []);
        const results = [];
        for (const s of statements) results.push({results: (await query(toPositional(s.sql), s.args)).rows});
        return results;
      });
    } catch (e) { throw pgError(e); }
  }
  return {prepare: (sql: string) => new PgStatement(executor, sql), batch, snapshot};
}

// ===== Executor do aplicativo: pg.Pool configurado só por variáveis de ambiente.
let pool: Pool | null = null;
function appPool(): Pool {
  if (pool) return pool;
  if (!process.env.DATABASE_URL && !process.env.PGHOST) throw Error('Banco PostgreSQL não configurado (DATABASE_URL ou PGHOST).');
  const max = Number(process.env.ESTOQUE_CHAPAS_PG_POOL_MAX || 10);
  pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL || undefined,
    max: Number.isInteger(max) && max > 0 ? max : 10,
    application_name: 'estoque-chapas',
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: 30000,
  });
  // Erro numa conexão ociosa não pode derrubar o servidor; a conexão é descartada pelo pool.
  pool.on('error', e => console.error('[estoque-chapas] conexão PostgreSQL ociosa falhou:', e.message));
  return pool;
}

// Executor sobre um pg.Pool (o do app, ou um criado pelos testes com PostgreSQL real).
export const executorFor = (getPool: () => Pool): PgExecutor => ({
  async query(sql, params) {
    const r = await getPool().query(sql, params);
    return {rows: r.rows, rowCount: r.rowCount ?? 0};
  },
  async transaction(fn) {
    const client: PoolClient = await getPool().connect();
    let broken = false;
    // Erro de rede/protocolo numa conexão emprestada: sem este ouvinte o Node derruba o processo
    // (uncaughtException). A conexão é marcada e descartada; a transação em curso falha e é desfeita no servidor.
    const onError = (e: Error) => { broken = true; console.error('[estoque-chapas] conexão PostgreSQL falhou durante a transação:', e.message); };
    client.on('error', onError);
    try {
      await client.query('BEGIN');
      const result = await fn(async (sql, params) => {
        const r = await client.query(sql, params);
        return {rows: r.rows, rowCount: r.rowCount ?? 0};
      });
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
      throw e;
    } finally {
      client.off('error', onError);
      client.release(broken);   // conexão com erro ou ROLLBACK falho é descartada, não volta ao pool
    }
  },
});
const poolExecutor = executorFor(appPool);

export function postgresDatabase() {
  return createPgDatabase(poolExecutor);
}
