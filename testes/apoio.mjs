// Apoio aos testes automatizados (Fase 2B). Cria SOMENTE bancos novos e descartáveis:
// PGlite em memória e cópias SQLite dentro de testes\saida\<execução>\. Nunca abre o banco de origem:
// copia o arquivo e confere o SHA-256 da origem antes e depois.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { dePglite } from '../scripts/pg/conexao.mjs';
import { unitWeight } from '../app/core.ts';
import { createPgDatabase } from '../lib/db/postgres.ts';
import { sqliteDatabaseForTests } from '../lib/db/index.ts';

export const RAIZ = fileURLToPath(new URL('..', import.meta.url));
export const LINHA_BASE = path.join(RAIZ, 'dados-teste', 'linha-base', 'estoque-chapas-teste-inicial.sqlite');
export const SAIDA = path.join(RAIZ, 'testes', 'saida', new Date().toISOString().replace(/\D/g, '').slice(0, 14));
export const USUARIO = { userId: 'teste-automatizado', email: 'teste-automatizado@estoquechapas.invalid' };
// Cluster PostgreSQL dos testes que desligam/ligam o servidor ou fazem backup: o .pg-dev deste projeto, ou um
// cluster ISOLADO com a mesma estrutura (pasta com data\, segredos\ com o arquivo de senhas, pg_ctl.log) indicado por
// ESTOQUE_CHAPAS_TESTE_PGDEV, na porta ESTOQUE_CHAPAS_TESTE_PG_PORTA. Binários: sempre os do .pg-dev.
export const PGDEV = process.env.ESTOQUE_CHAPAS_TESTE_PGDEV ? path.resolve(process.env.ESTOQUE_CHAPAS_TESTE_PGDEV) : path.join(RAIZ, '.pg-dev');
export const PG_BIN = path.join(RAIZ, '.pg-dev', 'pgsql', 'bin');
export const PG_PORTA = Number(process.env.ESTOQUE_CHAPAS_TESTE_PG_PORTA || 55432);

export const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex').toUpperCase();

// ---------- mini executor de testes
const resultados = [];
let atual = null;
export async function teste(nome, fn) {
  atual = { nome, verificacoes: 0, falha: null };
  const t0 = Date.now();
  try { await fn(); } catch (e) { atual.falha = e?.stack || String(e); }
  atual.ms = Date.now() - t0;
  resultados.push(atual);
  console.log(`${atual.falha ? 'FALHOU' : 'ok    '} ${nome} (${atual.verificacoes} verificações, ${atual.ms} ms)`);
  if (atual.falha) console.log('       ' + atual.falha.split('\n').slice(0, 6).join('\n       '));
}
export function ok(cond, msg, detalhe) {
  if (atual) atual.verificacoes++;
  if (!cond) throw Error(msg + (detalhe !== undefined ? ' — ' + (typeof detalhe === 'string' ? detalhe : JSON.stringify(detalhe)) : ''));
}
export const igual = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg, `obtido ${JSON.stringify(a)} | esperado ${JSON.stringify(b)}`);
export async function falha(promessa, regex, msg) {
  let erro = null;
  try { await promessa; } catch (e) { erro = e; }
  ok(erro, msg + ': deveria ter sido recusado');
  ok(regex.test(String(erro?.message)), msg + ': mensagem inesperada', String(erro?.message));
  return erro;
}
export const resultadosDosTestes = () => resultados;

// ---------- cópias descartáveis
export function copiaDescartavel(origem, nome) {
  mkdirSync(SAIDA, { recursive: true });
  const antes = sha256(origem);
  const destino = path.join(SAIDA, nome);
  if (existsSync(destino)) throw Error('cópia já existe: ' + destino);
  copyFileSync(origem, destino);
  if (existsSync(origem + '-wal') && statSync(origem + '-wal').size > 0) copyFileSync(origem + '-wal', destino + '-wal');
  if (sha256(origem) !== antes) throw Error('!!! a origem mudou durante a cópia: ' + origem);
  return { caminho: destino, origemSha256: antes };
}

// ---------- bancos
export async function novoPglite() {
  const db = new PGlite();
  await db.waitReady;
  const q = dePglite(db);
  const app = createPgDatabase({ query: q.query, transaction: (fn) => q.transaction((t) => fn(t.query)) });
  return { db, q, app, fechar: () => db.close() };
}
export function sqliteDescartavel(caminho) {
  const conn = new DatabaseSync(caminho, { enableForeignKeyConstraints: true, timeout: 5000 });
  return { conn, app: sqliteDatabaseForTests(conn), fechar: () => conn.close() };
}
// Auditoria de edições (equivalente SQLite da migração 0003) numa cópia descartável.
export const SQLITE_AUDITORIA = path.join(RAIZ, 'drizzle', '0005_auditoria_edicoes.sql');
export const aplicarAuditoriaSqlite = (conn) => conn.exec(readFileSync(SQLITE_AUDITORIA, 'utf8'));

// ---------- estado e invariantes (mesmas regras I1–I6, I11, I12 da Fase 2A)
export const ordenar = (lista) => [...lista].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
export const pesoFisico = (s) => s.items.filter(i => i.status === 'stored' && i.quantity > 0).reduce((a, i) => a + unitWeight(i) * i.quantity, 0);
export const contagens = (s) => Object.fromEntries(['lots', 'items', 'reservations', 'returns', 'events', 'clients', 'materials', 'alloys', 'thicknesses'].map(k => [k, s[k].length]));
export function invariantes(s) {
  const v = [], ops = new Map(), retPorRes = new Map(), ativas = new Map();
  for (const e of s.events) ops.set(e.operation_id, (ops.get(e.operation_id) || 0) + 1);
  for (const t of s.returns) retPorRes.set(t.reservation_id, (retPorRes.get(t.reservation_id) || 0) + 1);
  for (const r of s.reservations) if (r.status === 'reserved') ativas.set(r.item_id, (ativas.get(r.item_id) || 0) + r.quantity);
  const itens = new Map(s.items.map(i => [i.id, i])), lotes = new Set(s.lots.map(l => l.id)), reservas = new Set(s.reservations.map(r => r.id));
  for (const i of s.items) {
    if (!(i.reserved >= 0 && i.reserved <= i.quantity)) v.push(`I1 ${i.id}: reserved ${i.reserved} fora de 0..${i.quantity}`);
    if (i.reserved > 0 && i.status !== 'stored') v.push(`I1 ${i.id}: reservado com status ${i.status}`);
    if ((ativas.get(i.id) || 0) !== i.reserved) v.push(`I2 ${i.id}: reserved ${i.reserved} ≠ reservas ativas ${ativas.get(i.id) || 0}`);
    if ((i.destination === 'return' || i.status === 'returned') && i.reserved !== 0) v.push(`I11 ${i.id}: destino/devolvido com reserva`);
    if (!['stored', 'returned'].includes(i.status)) v.push(`I12 ${i.id}: status ${i.status}`);
    if (!lotes.has(i.lot_id)) v.push(`FK ${i.id}: lote inexistente`);
    if (i.parent_id && !itens.has(i.parent_id)) v.push(`FK ${i.id}: parent_id inexistente`);
  }
  for (const [op, n] of ops) if (n > 1) v.push(`I5 operation_id repetido: ${op} (${n})`);
  for (const r of s.reservations) {
    const cut = ops.get('cut:' + r.id) || 0, cancel = ops.get('cancel:' + r.id) || 0, nret = retPorRes.get(r.id) || 0;
    if (!itens.has(r.item_id)) v.push(`FK reserva ${r.id}: item inexistente`);
    if (!['reserved', 'cut', 'cancelled'].includes(r.status)) v.push(`I4 ${r.id}: status ${r.status}`);
    if (r.status === 'cut' && (cut !== 1 || cancel !== 0 || nret !== 1 || !r.cut_at || !r.confirmed_by)) v.push(`I4/I5 cortada ${r.id}: cut ${cut}, cancel ${cancel}, returns ${nret}`);
    if (r.status === 'cancelled' && (cancel !== 1 || cut !== 0 || nret !== 0 || r.cut_at)) v.push(`I4/I5 cancelada ${r.id}`);
    if (r.status === 'reserved' && (cut || cancel || nret || r.cut_at)) v.push(`I4/I5 ativa ${r.id} com desfecho registrado`);
  }
  for (const t of s.returns) {
    if (!reservas.has(t.reservation_id)) v.push(`FK devolução ${t.id}: reserva inexistente`);
    if (!['pending', 'not_expected', 'received', 'none'].includes(t.status)) v.push(`I12 devolução ${t.id}: status ${t.status}`);
    const n = s.items.filter(i => i.return_id === t.id).length;
    if (t.status === 'received' ? n !== 1 : n !== 0) v.push(`I6 devolução ${t.id} (${t.status}): ${n} item(ns)`);
  }
  return v;
}
