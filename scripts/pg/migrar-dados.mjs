// Migração de dados SQLite -> PostgreSQL do Estoque de Chapas. Idempotente e verificável.
//  1. Abre a ORIGEM em modo somente leitura. A origem precisa ser uma CÓPIA: caminhos protegidos são recusados,
//     e o SHA-256 da origem é conferido antes e depois (a cópia não pode mudar).
//  2. Valida a origem: colunas iguais às do destino, tipos, domínios, referências e invariantes do estoque.
//  3. Numa única transação: INSERT ... ON CONFLICT (id) DO NOTHING em ordem de dependência; depois confere,
//     campo a campo, que o destino tem exatamente as linhas da origem (nem a mais, nem diferentes), além de
//     contagens, somas de quantidades e peso físico. Qualquer divergência -> ROLLBACK (nada fica gravado).
//  Rodar de novo não duplica nada: linhas idênticas são puladas e a conferência se repete.
//
// Uso: node scripts/pg/migrar-dados.mjs --origem C:\caminho\copia.sqlite [--somente-verificar]
//        [--relatorio C:\caminho\relatorio.json] [--permitir-avisos]
// Conexão por DATABASE_URL (ou PG*). O esquema é aplicado antes (scripts/pg/migracoes.mjs).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { unitWeight } from '../../app/core.ts';
import { abrirPg, destinoSeguro } from './conexao.mjs';
import { aplicarMigracoes } from './migracoes.mjs';

// Ordem de dependência (pais antes de filhos). items.parent_id/return_id são FKs adiáveis (checadas no COMMIT).
export const TABELAS = ['catalog_materials', 'catalog_alloys', 'catalog_clients', 'catalog_thicknesses', 'lots', 'items', 'reservations', 'returns', 'events'];
const IGNORADAS = new Set(['_cf_METADATA', 'd1_migrations', 'sqlite_sequence']);
const PROTEGIDOS = ['.wrangler', 'teste-cancelamento', 'backup', 'linha-base', 'estado-site', 'estoque-chapas-demo'];

const sha256Arquivo = (p) => createHash('sha256').update(readFileSync(p)).digest('hex').toUpperCase();
const canonico = (linha, colunas) => JSON.stringify(colunas.map(c => linha[c] ?? null));

export function verificarCaminhoOrigem(origem) {
  if (!origem || !path.isAbsolute(origem)) throw Error('Informe --origem com caminho absoluto da CÓPIA do banco SQLite.');
  if (!existsSync(origem) || !lstatSync(origem).isFile() || lstatSync(origem).isSymbolicLink()) throw Error('Origem inexistente ou não é arquivo comum.');
  const real = realpathSync.native(origem).toLowerCase();
  const proibido = PROTEGIDOS.find(p => real.includes(p.toLowerCase()));
  if (proibido) throw Error(`Origem recusada: o caminho contém "${proibido}". Copie o banco para uma pasta de trabalho e migre a cópia.`);
  return real;
}

// ---------- leitura e validação da origem (somente leitura)
export function lerOrigem(origem) {
  const db = new DatabaseSync(origem, { readOnly: true });
  try {
    const tabelas = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
    const desconhecidas = tabelas.filter(t => !TABELAS.includes(t) && !IGNORADAS.has(t));
    const faltando = TABELAS.filter(t => !tabelas.includes(t));
    const dados = {}, colunas = {};
    for (const t of TABELAS.filter(t => tabelas.includes(t))) {
      colunas[t] = db.prepare(`PRAGMA table_info("${t}")`).all().map(c => c.name).sort();
      dados[t] = db.prepare(`SELECT * FROM "${t}" ORDER BY id`).all().map(r => ({ ...r }));
    }
    return { tabelas, desconhecidas, faltando, dados, colunas };
  } finally { db.close(); }
}

export function validarOrigem(o, tiposDestino) {
  const erros = [], avisos = [];
  if (o.faltando.length) erros.push('tabelas ausentes na origem: ' + o.faltando.join(', '));
  if (o.desconhecidas.length) erros.push('tabelas da origem sem destino (não seriam migradas): ' + o.desconhecidas.join(', '));
  for (const t of TABELAS) {
    if (!o.dados[t]) continue;
    const destino = Object.keys(tiposDestino[t] ?? {}).sort();
    const so = o.colunas[t].filter(c => !destino.includes(c)), sd = destino.filter(c => !o.colunas[t].includes(c));
    if (so.length) erros.push(`${t}: colunas só na origem: ${so.join(', ')}`);
    if (sd.length) erros.push(`${t}: colunas só no destino: ${sd.join(', ')}`);
    const ids = new Set();
    for (const r of o.dados[t]) {
      if (typeof r.id !== 'string' || !r.id) erros.push(`${t}: id inválido ${JSON.stringify(r.id)}`);
      if (ids.has(r.id)) erros.push(`${t}: id duplicado ${r.id}`); ids.add(r.id);
      for (const [c, tipo] of Object.entries(tiposDestino[t] ?? {})) {
        const v = r[c];
        if (v === null || v === undefined) { if (tipo.notNull) erros.push(`${t} ${r.id}: ${c} nulo em coluna NOT NULL`); continue; }
        if (tipo.tipo === 'integer' && !Number.isInteger(v)) erros.push(`${t} ${r.id}: ${c}=${JSON.stringify(v)} não é inteiro`);
        if (tipo.tipo === 'double precision' && !(typeof v === 'number' && Number.isFinite(v))) erros.push(`${t} ${r.id}: ${c}=${JSON.stringify(v)} não é número`);
        if (tipo.tipo === 'text' && typeof v !== 'string') erros.push(`${t} ${r.id}: ${c}=${JSON.stringify(v)} não é texto`);
      }
    }
  }
  const d = o.dados, porId = (t) => new Map((d[t] ?? []).map(r => [r.id, r]));
  const lots = porId('lots'), items = porId('items'), res = porId('reservations'), rets = porId('returns'), mats = porId('catalog_materials');
  const dominio = (t, c, valores) => { for (const r of d[t] ?? []) if (!valores.includes(r[c])) erros.push(`${t} ${r.id}: ${c}=${JSON.stringify(r[c])} fora de ${valores.join('/')}`); };
  dominio('items', 'kind', ['sheet', 'remnant']); dominio('items', 'destination', ['store', 'return']); dominio('items', 'status', ['stored', 'returned']);
  dominio('reservations', 'status', ['reserved', 'cut', 'cancelled']); dominio('reservations', 'destination', ['store', 'return']); dominio('reservations', 'expected', [0, 1]);
  dominio('returns', 'status', ['pending', 'not_expected', 'received', 'none']); dominio('returns', 'destination', ['store', 'return']);
  dominio('lots', 'owner', ['company', 'client']); dominio('catalog_clients', 'owner', ['company', 'client']);
  for (const t of ['catalog_clients', 'catalog_materials', 'catalog_alloys', 'catalog_thicknesses']) dominio(t, 'active', [0, 1]);
  for (const a of d.catalog_alloys ?? []) if (!mats.has(a.material_id)) erros.push(`catalog_alloys ${a.id}: material ${a.material_id} inexistente`);
  for (const l of d.lots ?? []) if (!(l.initial_qty > 0)) erros.push(`lots ${l.id}: initial_qty ${l.initial_qty}`);
  for (const i of d.items ?? []) {
    if (!lots.has(i.lot_id)) erros.push(`items ${i.id}: lote ${i.lot_id} inexistente`);
    if (i.parent_id !== null && !items.has(i.parent_id)) erros.push(`items ${i.id}: parent_id ${i.parent_id} inexistente`);
    if (i.return_id !== null && !rets.has(i.return_id)) erros.push(`items ${i.id}: return_id ${i.return_id} inexistente`);
    if (!(i.quantity >= i.reserved && i.reserved >= 0)) erros.push(`items ${i.id}: quantity ${i.quantity} / reserved ${i.reserved}`);
    if (i.status !== 'stored' && i.reserved !== 0) erros.push(`items ${i.id}: reservado com status ${i.status}`);
  }
  for (const r of d.reservations ?? []) {
    if (!items.has(r.item_id)) erros.push(`reservations ${r.id}: item ${r.item_id} inexistente`);
    if (!(r.quantity > 0)) erros.push(`reservations ${r.id}: quantity ${r.quantity}`);
  }
  const retPorRes = new Map();
  for (const t of d.returns ?? []) {
    if (!res.has(t.reservation_id)) erros.push(`returns ${t.id}: reserva ${t.reservation_id} inexistente`);
    if (!items.has(t.item_id)) erros.push(`returns ${t.id}: item ${t.item_id} inexistente`);
    retPorRes.set(t.reservation_id, (retPorRes.get(t.reservation_id) || 0) + 1);
  }
  for (const [rid, n] of retPorRes) if (n > 1) erros.push(`returns: ${n} devoluções para a reserva ${rid}`);
  const retItens = new Map(); for (const i of d.items ?? []) if (i.return_id) retItens.set(i.return_id, (retItens.get(i.return_id) || 0) + 1);
  for (const [rid, n] of retItens) if (n > 1) erros.push(`items: ${n} itens para a devolução ${rid}`);
  const ops = new Map(); for (const e of d.events ?? []) ops.set(e.operation_id, (ops.get(e.operation_id) || 0) + 1);
  for (const [op, n] of ops) if (n > 1) erros.push(`events: operation_id repetido ${op} (${n})`);
  // Invariantes de negócio (avisos: a origem é migrada fielmente, mas a divergência precisa ser vista por alguém).
  const ativas = new Map(); for (const r of d.reservations ?? []) if (r.status === 'reserved') ativas.set(r.item_id, (ativas.get(r.item_id) || 0) + r.quantity);
  for (const i of d.items ?? []) if ((ativas.get(i.id) || 0) !== i.reserved) avisos.push(`I2 items ${i.id}: reserved ${i.reserved} ≠ reservas ativas ${ativas.get(i.id) || 0}`);
  for (const r of d.reservations ?? []) {
    const cut = ops.get('cut:' + r.id) || 0, cancel = ops.get('cancel:' + r.id) || 0, nret = retPorRes.get(r.id) || 0;
    if (r.status === 'cut' && (nret !== 1 || !r.cut_at)) avisos.push(`I4 reserva cortada ${r.id}: ${nret} devolução(ões), cut_at ${r.cut_at}`);
    if (r.status === 'cut' && cut === 0) avisos.push(`I5 reserva cortada ${r.id} sem evento cut:<id> (pode ser registro anterior ao padrão atual)`);
    if (r.status === 'cancelled' && cancel === 0) avisos.push(`I5 reserva cancelada ${r.id} sem evento cancel:<id> (pode ser registro anterior ao padrão atual)`);
    if (r.status === 'cancelled' && nret !== 0) avisos.push(`I4 reserva cancelada ${r.id} com devolução`);
  }
  for (const t of d.returns ?? []) {
    const n = retItens.get(t.id) || 0;
    if (t.status === 'received' ? n !== 1 : n !== 0) avisos.push(`I6 devolução ${t.id} (${t.status}): ${n} item(ns)`);
  }
  return { erros, avisos };
}

export function resumo(dados) {
  const it = dados.items ?? [];
  return {
    contagens: Object.fromEntries(TABELAS.map(t => [t, (dados[t] ?? []).length])),
    soma_quantity: it.reduce((a, i) => a + i.quantity, 0),
    soma_reserved: it.reduce((a, i) => a + i.reserved, 0),
    soma_reservas_ativas: (dados.reservations ?? []).filter(r => r.status === 'reserved').reduce((a, r) => a + r.quantity, 0),
    peso_fisico_kg: Number(it.filter(i => i.status === 'stored' && i.quantity > 0).reduce((a, i) => a + unitWeight(i) * i.quantity, 0).toFixed(6)),
  };
}

export async function tiposDoDestino(q) {
  const r = await q.query(`SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ANY($1)`, [TABELAS]);
  const t = {};
  for (const c of r.rows) (t[c.table_name] ??= {})[c.column_name] = { tipo: c.data_type, notNull: c.is_nullable === 'NO' };
  return t;
}

// ---------- migração + conferência (uma transação)
export async function migrar(q, origem, { somenteVerificar = false, permitirAvisos = false, log = console.log } = {}) {
  const real = verificarCaminhoOrigem(origem);
  const hashAntes = sha256Arquivo(origem);
  const o = lerOrigem(origem);
  const tipos = await tiposDoDestino(q);
  if (!TABELAS.every(t => tipos[t])) throw Error('Esquema do destino incompleto: aplique as migrações antes (scripts/pg/migracoes.mjs).');
  const { erros, avisos } = validarOrigem(o, tipos);
  const relatorio = { origem: real, origem_sha256: hashAntes, destino: destinoSeguro(), quando: new Date().toISOString(),
    modo: somenteVerificar ? 'somente-verificar' : 'migrar', erros_origem: erros, avisos_origem: avisos, origem_resumo: resumo(o.dados) };
  if (erros.length) { relatorio.resultado = 'RECUSADA: origem inválida'; return relatorio; }
  if (avisos.length && !permitirAvisos && !somenteVerificar) { relatorio.resultado = 'RECUSADA: avisos de invariantes (revise e use --permitir-avisos)'; return relatorio; }

  const inseridas = {}, puladas = {};
  const divergencias = [];
  try {
    await q.transaction(async (t) => {
      await t.query('SET CONSTRAINTS ALL DEFERRED');
      // Impede gravações do aplicativo no meio da migração/conferência.
      await t.query(`LOCK TABLE ${TABELAS.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
      for (const tab of TABELAS) {
        const cols = o.colunas[tab];
        inseridas[tab] = 0; puladas[tab] = 0;
        if (somenteVerificar) continue;
        const sql = `INSERT INTO ${tab} (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT (id) DO NOTHING`;
        for (const r of o.dados[tab]) {
          const res = await t.query(sql, cols.map(c => r[c] ?? null));
          if (res.rowCount === 1) inseridas[tab]++; else puladas[tab]++;
        }
      }
      // Força a checagem das FKs adiadas aqui, para o erro aparecer antes da conferência.
      await t.query('SET CONSTRAINTS ALL IMMEDIATE');
      const destino = {};
      for (const tab of TABELAS) {
        const cols = o.colunas[tab];
        // COLLATE "C": mesma ordem byte a byte do SQLite (as somas em ponto flutuante dependem da ordem).
        destino[tab] = (await t.query(`SELECT ${cols.join(',')} FROM ${tab} ORDER BY id COLLATE "C"`)).rows;
        const mapa = new Map(destino[tab].map(r => [r.id, canonico(r, cols)]));
        for (const r of o.dados[tab]) {
          const alvo = mapa.get(r.id);
          if (alvo === undefined) divergencias.push(`${tab} ${r.id}: ausente no destino`);
          else if (alvo !== canonico(r, cols)) divergencias.push(`${tab} ${r.id}: conteúdo diferente no destino`);
          mapa.delete(r.id);
        }
        for (const id of mapa.keys()) divergencias.push(`${tab} ${id}: existe só no destino`);
      }
      // Integridade referencial conferida pelo próprio PostgreSQL (além das FKs).
      const orfaos = (await t.query(`SELECT
        (SELECT count(*) FROM items i WHERE NOT EXISTS (SELECT 1 FROM lots l WHERE l.id=i.lot_id))::int AS itens_sem_lote,
        (SELECT count(*) FROM reservations r WHERE NOT EXISTS (SELECT 1 FROM items i WHERE i.id=r.item_id))::int AS reservas_sem_item,
        (SELECT count(*) FROM returns t WHERE NOT EXISTS (SELECT 1 FROM reservations r WHERE r.id=t.reservation_id))::int AS devolucoes_sem_reserva,
        (SELECT count(*) FROM items i WHERE i.reserved <> COALESCE((SELECT sum(quantity) FROM reservations r WHERE r.item_id=i.id AND r.status='reserved'),0))::int AS reserved_divergente`)).rows[0];
      relatorio.destino_sql = orfaos;
      relatorio.destino_resumo = resumo(destino);
      const ro = JSON.stringify(relatorio.origem_resumo), rd = JSON.stringify(relatorio.destino_resumo);
      if (ro !== rd) divergencias.push(`resumo diferente: origem ${ro} | destino ${rd}`);
      if (orfaos.itens_sem_lote || orfaos.reservas_sem_item || orfaos.devolucoes_sem_reserva) divergencias.push('vínculos órfãos no destino: ' + JSON.stringify(orfaos));
      if (divergencias.length) throw Object.assign(Error('CONFERÊNCIA REPROVADA'), { conferencia: true });
      if (somenteVerificar) throw Object.assign(Error('somente verificação: nada gravado'), { somenteVerificar: true });
    });
    relatorio.resultado = 'APROVADA: migrada e conferida (COMMIT)';
  } catch (e) {
    if (e.somenteVerificar) relatorio.resultado = 'APROVADA: destino idêntico à origem (somente verificação, nada gravado)';
    else relatorio.resultado = (e.conferencia ? 'REPROVADA: ' : 'ERRO: ') + e.message + ' (ROLLBACK: nada gravado)';
  }
  relatorio.inseridas = inseridas; relatorio.puladas = puladas; relatorio.divergencias = divergencias;
  const hashDepois = sha256Arquivo(origem);
  relatorio.origem_sha256_depois = hashDepois;
  if (hashDepois !== hashAntes) relatorio.resultado = '!!! ORIGEM ALTERADA DURANTE A MIGRAÇÃO — ' + relatorio.resultado;
  log(relatorio.resultado);
  return relatorio;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const a = process.argv.slice(2), val = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  const origem = val('--origem'), rel = val('--relatorio');
  const { q, fechar } = await abrirPg();
  let r;
  try {
    console.log('destino:', destinoSeguro());
    if (!a.includes('--somente-verificar')) await aplicarMigracoes(q);
    r = await migrar(q, origem, { somenteVerificar: a.includes('--somente-verificar'), permitirAvisos: a.includes('--permitir-avisos') });
  } finally { await fechar(); }
  console.log(JSON.stringify({ ...r, avisos_origem: r.avisos_origem.length + ' aviso(s)' }, null, 2));
  if (r.avisos_origem.length) console.log('avisos:\n  ' + r.avisos_origem.join('\n  '));
  if (rel) writeFileSync(rel, JSON.stringify(r, null, 2));
  process.exitCode = r.resultado.startsWith('APROVADA') ? 0 : 1;
}
