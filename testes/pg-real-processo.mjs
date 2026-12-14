// Processo filho de testes/pg-real-extra.mjs: simula UMA instância do app (pool próprio, processo próprio).
// Lê a lista de operações de um arquivo JSON, executa com a concorrência pedida e imprime o resultado em JSON.
// Uso (só pelo teste): node --import ./testes/resolver-ts.mjs testes/pg-real-processo.mjs <schema> <tarefas.json> <concorrencia>
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { createPgDatabase, executorFor } from '../lib/db/postgres.ts';
import { applyOperation, friendlyError } from '../app/api/inventory/service.ts';

const [schema, arquivo, conc] = process.argv.slice(2);
if (process.env.ESTOQUE_CHAPAS_PG_TESTE !== 'confirmo' || !/^ec_extra_\d{14}$/.test(schema ?? '')) throw Error('uso inválido');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL || undefined, options: `-c search_path=${schema}`, max: 5, application_name: 'estoque-chapas-teste-processo' });
const app = createPgDatabase(executorFor(() => pool));
const tarefas = JSON.parse(readFileSync(arquivo, 'utf8'));
const usuario = { userId: 'processo-' + process.pid, email: `processo-${process.pid}@estoquechapas.invalid` };
const resultados = [];
await Promise.all(Array.from({ length: Number(conc) || 1 }, async () => {
  for (let t; (t = tarefas.shift());) {
    try { const r = await applyOperation(app, usuario, t); resultados.push({ ...t, ok: true, repeated: !!r.repeated }); }
    catch (e) { resultados.push({ ...t, ok: false, erro: friendlyError(e) }); }
  }
}));
await pool.end();
process.stdout.write(JSON.stringify({ pid: process.pid, resultados }));
