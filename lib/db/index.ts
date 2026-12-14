// Camada de banco da execução local (Node.js + SQLite) — Fase 2A da migração.
// Reproduz só a parte da API do Cloudflare D1 que o sistema usa: prepare/bind/first/all e batch.
// O SQL e as regras de negócio não mudam; muda apenas a origem do banco.
import fs from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {postgresDatabase} from './postgres';

// Único arquivo que esta camada aceita abrir.
const AUTHORIZED = 'C:\\Projetos\\estoque-chapas-local\\dados-teste\\estoque-chapas-teste.sqlite';
const FORBIDDEN = ['estoque-chapas-demo', 'estado-site', 'teste-cancelamento', 'backup-banco-local', '.wrangler', 'appdata\\local\\temp'];
const UNAVAILABLE = 'Banco de validação indisponível.';

type Value = null | number | bigint | string | Uint8Array;
let connection: DatabaseSync | null = null;

// Identidade física do arquivo (NTFS file id + volume), para detectar troca entre verificação e abertura.
const identity = (p: string) => { const s = fs.statSync(p, {bigint: true}); return `${s.dev}:${s.ino}`; };

// Pacote de DEMONSTRAÇÃO (scripts/demo, ESTOQUE_CHAPAS_MODO=demonstracao): só o banco FICTÍCIO de trabalho dentro da pasta
// do próprio pacote (<pacote>\dados\trabalho\demonstracao.sqlite), e só se a pasta tiver a marca do pacote.
// Mesmas proteções do teste local: arquivo já existente, sem links, caminho real igual ao esperado.
const DEMO_FORBIDDEN = ['estoque-chapas-demo\\', '\\dados-teste\\', '\\.pg-dev\\', '\\backups'];
function demoPath(): string {
  const raiz = process.env.ESTOQUE_CHAPAS_DEMO_RAIZ?.trim();
  if (!raiz || !path.isAbsolute(raiz) || !fs.existsSync(path.join(/*turbopackIgnore: true*/ raiz, '.estoque-chapas-demonstracao'))) throw Error(UNAVAILABLE);
  const file = path.join(/*turbopackIgnore: true*/ path.resolve(raiz), 'dados', 'trabalho', 'demonstracao.sqlite');
  const lower = file.toLowerCase();
  if (DEMO_FORBIDDEN.some(f => lower.includes(f))) throw Error(UNAVAILABLE);
  if (!fs.existsSync(/*turbopackIgnore: true*/ file) || !fs.lstatSync(/*turbopackIgnore: true*/ file).isFile()) throw Error(UNAVAILABLE);
  if (fs.realpathSync.native(/*turbopackIgnore: true*/ file).toLowerCase() !== lower) throw Error(UNAVAILABLE);
  for (const p of [path.dirname(file), file, file + '-wal', file + '-shm', file + '-journal'])
    if (fs.existsSync(/*turbopackIgnore: true*/ p) && fs.lstatSync(/*turbopackIgnore: true*/ p).isSymbolicLink()) throw Error(UNAVAILABLE);
  return file;
}

function authorizedPath(): string {
  if (process.env.ESTOQUE_CHAPAS_MODO === 'demonstracao') return demoPath();
  const raw = process.env.ESTOQUE_CHAPAS_SQLITE_PATH?.trim();
  if (!raw || !path.isAbsolute(raw)) throw Error(UNAVAILABLE);
  const resolved = path.resolve(raw);
  const lower = resolved.toLowerCase();
  if (lower !== AUTHORIZED.toLowerCase() || FORBIDDEN.some(f => lower.includes(f))) throw Error(UNAVAILABLE);
  // Nunca deixar o SQLite criar um banco novo por causa de um caminho errado.
  // (/*turbopackIgnore*/: caminhos só conhecidos em execução; sem a marca, o build rastreava o projeto inteiro.)
  if (!fs.existsSync(/*turbopackIgnore: true*/ resolved) || !fs.lstatSync(/*turbopackIgnore: true*/ resolved).isFile()) throw Error(UNAVAILABLE);
  // Links simbólicos e junções: o caminho real (todas as pastas resolvidas) precisa ser o autorizado,
  // e nem o banco, nem os arquivos auxiliares, nem a pasta podem ser links.
  if (fs.realpathSync.native(/*turbopackIgnore: true*/ resolved).toLowerCase() !== AUTHORIZED.toLowerCase()) throw Error(UNAVAILABLE);
  for (const p of [path.dirname(resolved), resolved, resolved + '-wal', resolved + '-shm'])
    if (fs.existsSync(/*turbopackIgnore: true*/ p) && fs.lstatSync(/*turbopackIgnore: true*/ p).isSymbolicLink()) throw Error(UNAVAILABLE);
  return resolved;
}

function open(): DatabaseSync {
  if (connection) return connection;
  const file = authorizedPath();
  const before = identity(file);
  // getBuiltinModule evita que o empacotador do Next tente embutir o módulo nativo.
  const sqlite = process.getBuiltinModule('node:sqlite');
  const db = new sqlite.DatabaseSync(file, {enableForeignKeyConstraints: true, timeout: 5000});
  // O arquivo aberto precisa ser o mesmo que foi verificado (proteção contra troca no intervalo).
  // (file já é o caminho autorizado: AUTHORIZED no teste local, o do pacote na demonstração.)
  if (identity(file) !== before || fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) {
    db.close();
    throw Error(UNAVAILABLE);
  }
  connection = db;
  return db;
}

// Mantém o formato de erro do D1 ("…: SQLITE_CONSTRAINT"), do qual depende a mensagem amigável de route.ts.
function d1Error(e: any): Error {
  const msg = String(e?.message ?? e);
  const constraint = (typeof e?.errcode === 'number' && (e.errcode & 0xff) === 19) || /constraint failed/i.test(msg);
  if (constraint && !msg.includes('SQLITE_CONSTRAINT')) return new Error(`${msg}: SQLITE_CONSTRAINT`, {cause: e});
  return e instanceof Error ? e : new Error(msg);
}

// Como no D1, booleanos viram 1/0; undefined continua sendo erro.
const bindable = (v: any): Value => (typeof v === 'boolean' ? (v ? 1 : 0) : v);

class Statement {
  readonly db: () => DatabaseSync; readonly sql: string; readonly args: Value[]; readonly expected?: number;
  constructor(db: () => DatabaseSync, sql: string, args: Value[] = [], expected?: number) {
    this.db = db; this.sql = sql; this.args = args; this.expected = expected;
  }
  bind(...args: any[]) { return new Statement(this.db, this.sql, args.map(bindable), this.expected); }
  // Dentro de batch(): exige que o comando altere exatamente n linhas; senão a transação inteira é desfeita.
  expect(n: number) { return new Statement(this.db, this.sql, this.args, n); }
  execute() {
    let r;
    try { r = this.db().prepare(this.sql).run(...this.args); } catch (e) { throw d1Error(e); }
    if (this.expected !== undefined && Number(r.changes) !== this.expected)
      throw new Error(`Registro alterado por outra operação (esperado ${this.expected}, alterado ${r.changes}): SQLITE_CONSTRAINT`);
    return r;
  }
  async first() {
    try { return this.db().prepare(this.sql).get(...this.args) ?? null; } catch (e) { throw d1Error(e); }
  }
  async all() {
    try { return {results: this.db().prepare(this.sql).all(...this.args)}; } catch (e) { throw d1Error(e); }
  }
}

// getDb devolve a conexão já validada; onBroken é chamado quando a conexão precisa ser descartada.
function createSqliteDatabase(getDb: () => DatabaseSync, onBroken: () => void) {
  let inBatch = false;
  // Equivalente ao d.batch() do D1: tudo ou nada, sem nenhum await entre BEGIN e COMMIT,
  // para que outra requisição nunca seja intercalada no meio da transação.
  async function batch(statements: Statement[]) {
    const db = getDb();
    if (inBatch || db.isTransaction) throw Error('Transação já em andamento.');
    inBatch = true;
    try {
      try { db.exec('BEGIN IMMEDIATE'); } catch (e) { throw d1Error(e); }
      try {
        const results = statements.map(s => {
          const r = s.execute();
          return {results: [], success: true, meta: {changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid)}};
        });
        db.exec('COMMIT');
        return results;
      } catch (e) {
        const original = d1Error(e);
        if (db.isTransaction) {
          try { db.exec('ROLLBACK'); }
          catch (rollbackError) {
            // Preserva o erro original e descarta a conexão, que pode ter ficado inconsistente.
            (original as any).rollbackError = rollbackError;
            try { db.close(); } catch {}
            onBroken();
          }
        }
        throw original;
      }
    } finally {
      inBatch = false;
    }
  }
  // Várias leituras num único retrato: tudo síncrono na mesma conexão, sem nenhum await no meio.
  async function snapshot(statements: Statement[]) {
    const db = getDb();
    try { return statements.map(s => ({results: db.prepare(s.sql).all(...s.args)})); } catch (e) { throw d1Error(e); }
  }
  return {prepare: (sql: string) => new Statement(getDb, sql), batch, snapshot};
}

let appSqlite: ReturnType<typeof createSqliteDatabase> | null = null;

// ESTOQUE_CHAPAS_DB=postgres usa o PostgreSQL (lib/db/postgres.ts); sem a variável, segue o SQLite de teste (Fase 2A).
export function database() {
  // A demonstração nunca usa PostgreSQL (nem por engano de configuração).
  if (process.env.ESTOQUE_CHAPAS_MODO === 'demonstracao' && (process.env.ESTOQUE_CHAPAS_DB || process.env.DATABASE_URL || process.env.PGHOST)) throw Error(UNAVAILABLE);
  if (process.env.ESTOQUE_CHAPAS_DB === 'postgres') return postgresDatabase();
  open();
  appSqlite ??= createSqliteDatabase(open, () => { connection = null; });
  return appSqlite;
}

// Só para testes automatizados: usa uma conexão que o próprio teste abriu (cópia descartável).
// A trava de caminho do aplicativo (authorizedPath) não é afetada.
export function sqliteDatabaseForTests(db: DatabaseSync) {
  return createSqliteDatabase(() => db, () => { throw Error('Conexão de teste descartada.'); });
}
