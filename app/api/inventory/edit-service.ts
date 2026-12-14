// Edição pela planilha do estoque (Etapa 2): edit_item (uma ou várias células — inclusive colagem), adjust_quantity
// (ajuste de inventário), admin_correction (correção administrativa, aplicada também aos retalhos derivados) e
// label_replaced (troca da etiqueta física). As regras ficam aqui e em ../../edit-rules.ts; a tela só antecipa avisos.
// Proteções iguais às demais operações (service.ts): cada UPDATE repete no WHERE o valor que a pessoa viu e as travas,
// com .expect(1); se algo mudou entre a leitura e a gravação, o lote inteiro é desfeito. A auditoria (item_changes, uma
// linha por item e campo) e a movimentação (events, em service.ts) vão no MESMO lote: tudo ou nada. Nada é apagado;
// identificadores, vínculos (lot_id, parent_id, return_id), contorno, quantidade inicial e datas de criação nunca mudam.
import {parseDrawer} from '../../core';
import {EDITABLE_FIELDS, FIELD_NAMES, LABEL_FIELDS, LOT_EDIT_FIELDS, PHYSICAL_FIELDS, PROPAGATED_FIELDS, REASON_MIN,
  correctionLock, dateInSaoPaulo, editLock, isCalendarDate, type EditContext} from '../../edit-rules';
import {readLabelStatus} from './history';

export const EDIT_ACTIONS = new Set(['edit_item', 'adjust_quantity', 'admin_correction', 'label_replaced']);
const uid = () => crypto.randomUUID().replaceAll('-', '').toUpperCase();
const clean = (v: any) => String(v ?? '').trim().replace(/\s+/g, ' ');
const fmt = (v: any) => (v === null || v === undefined ? null : String(v));
const show = (v: any) => (v === null || v === undefined || v === '' ? '—' : String(v));
const ref = (it: any) => (it.kind === 'remnant' ? 'Retalho ' : 'Chapa ') + String(it.id).slice(0, 10);
const MAX_CHANGES = 500;
// Travas repetidas no WHERE (valem mesmo se outra operação mudou o registro depois da leitura).
const ACTIVE = "status='stored' AND quantity>0";
// reserved=0 está na própria linha: se uma reserva entra enquanto a edição espera o bloqueio da linha, o PostgreSQL
// reavalia o WHERE com o valor novo (a subconsulta de reservas, sozinha, ainda usaria o retrato anterior).
const NO_LINKS = "reserved=0 AND parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.item_id=items.id AND r.status IN ('reserved','cut')) AND NOT EXISTS (SELECT 1 FROM items c WHERE c.parent_id=items.id)";
const NO_CONTOUR = "points IN ('[]','')";
const NO_RETURN_FLOW = "NOT EXISTS (SELECT 1 FROM items i WHERE i.lot_id=lots.id AND (i.destination='return' OR i.status='returned')) AND NOT EXISTS (SELECT 1 FROM returns t JOIN items i ON i.id=t.item_id WHERE i.lot_id=lots.id AND t.status IN ('pending','not_expected'))";
const NO_RETURNED = "NOT EXISTS (SELECT 1 FROM items i WHERE i.lot_id=lots.id AND i.status='returned')";
const DERIVED = new Set(['area', 'density', 'owner']);   // recalculados pelo servidor; registrados, mas não comparados com a tela

type Change = {item_id: string; lot_id: string; field: string; scope: 'item' | 'lote'; old_value: string | null; new_value: string | null; affects_label: number};
type Mutation = {statements: any[]; description: string; itemId: string};

// Item, lote e vínculos (mesmo cálculo que a tela faz com os dados carregados).
async function load(d: any, itemId: unknown) {
  const it = await d.prepare('SELECT * FROM items WHERE id=?').bind(clean(itemId)).first();
  if (!it) throw Error('Material não encontrado. Atualize a planilha.');
  const lot = await d.prepare('SELECT * FROM lots WHERE id=?').bind(it.lot_id).first();
  const c = await d.prepare(`SELECT
      (SELECT count(*) FROM reservations WHERE item_id=? AND status='reserved') AS active,
      (SELECT count(*) FROM reservations WHERE item_id=? AND status='cut') AS cut,
      (SELECT count(*) FROM items WHERE parent_id=?) AS children,
      (SELECT count(*) FROM items WHERE lot_id=? AND (destination='return' OR status='returned'))
        + (SELECT count(*) FROM returns t JOIN items i ON i.id=t.item_id WHERE i.lot_id=? AND t.status IN ('pending','not_expected')) AS flow,
      (SELECT count(*) FROM items WHERE lot_id=? AND status='returned') AS returned`)
    .bind(it.id, it.id, it.id, it.lot_id, it.lot_id, it.lot_id).first();
  const ctx: EditContext = {activeReservations: Number(c.active), cutReservations: Number(c.cut), children: Number(c.children),
    lotHasReturnFlow: Number(c.flow) > 0, lotHasReturned: Number(c.returned) > 0};
  return {it, lot, ctx};
}
async function descendantsOf(d: any, id: string) {
  return (await d.prepare(`WITH RECURSIVE arvore(id) AS (SELECT id FROM items WHERE parent_id=? UNION SELECT i.id FROM items i JOIN arvore a ON i.parent_id=a.id)
    SELECT items.* FROM items JOIN arvore ON arvore.id=items.id ORDER BY items.created, items.id`).bind(id).all()).results;
}
async function lotMembers(d: any, lotId: string) {
  return (await d.prepare('SELECT * FROM items WHERE lot_id=? ORDER BY created, id').bind(lotId).all()).results;
}

// O valor que a pessoa viu precisa ser o que está no banco agora.
function checkExpected(it: any, field: string, current: any, c: any) {
  if (!c || !('expected' in c)) throw Error(`${ref(it)} · ${FIELD_NAMES[field]}: valor anterior ausente. Atualize a planilha e tente de novo.`);
  if (fmt(c.expected) !== fmt(current)) throw Error(`${ref(it)} · ${FIELD_NAMES[field]}: o registro foi alterado por outra pessoa. Atualize a planilha e confira.`);
}
// Confirmação explícita: a lista enviada precisa ser exatamente a lista de registros afetados agora.
function checkConfirmation(confirmed: unknown, affected: string[], what: string) {
  const sent = Array.isArray(confirmed) ? [...new Set(confirmed.map(String))].sort() : null;
  if (!sent) throw Error(`${what} altera ${affected.length} registro(s). Confirme a lista de chapas e retalhos afetados antes de salvar.`);
  if (JSON.stringify(sent) !== JSON.stringify([...affected].sort())) throw Error('A lista de chapas e retalhos afetados mudou desde a confirmação. Atualize e confirme de novo.');
}
function reasonOf(p: any) {
  const r = clean(p.reason);
  if (r.length < REASON_MIN) throw Error(`Informe a justificativa (mínimo de ${REASON_MIN} caracteres).`);
  if (r.length > 300) throw Error('Justificativa: no máximo 300 caracteres.');
  return r;
}

async function activeRow(d: any, table: string, id: unknown, message: string) {
  const r = await d.prepare(`SELECT * FROM ${table} WHERE id=? AND active=1`).bind(clean(id)).first();
  if (!r) throw Error(message);
  return r;
}
// Valor novo de um campo do item (cadastros para espessura, material e liga; densidade sempre do cadastro).
async function resolveItemField(d: any, field: string, value: any): Promise<{sets: Record<string, any>; meta: Record<string, any>}> {
  switch (field) {
    case 'thickness': { const t = await activeRow(d, 'catalog_thicknesses', value, 'Espessura: selecione uma espessura ativa do cadastro.'); return {sets: {thickness: Number(t.value)}, meta: {}}; }
    case 'width': case 'height': {
      const n = Number(String(value ?? '').replace(',', '.'));
      if (!Number.isFinite(n) || n <= 0 || n > 100000) throw Error(`${FIELD_NAMES[field]}: informe um número positivo, em milímetros.`);
      return {sets: {[field]: n}, meta: {}};
    }
    case 'material': { const m = await activeRow(d, 'catalog_materials', value, 'Material: selecione um material ativo do cadastro.'); return {sets: {material: m.name, density: Number(m.density)}, meta: {materialId: m.id}}; }
    case 'alloy': { const a = await activeRow(d, 'catalog_alloys', value, 'Liga: selecione uma liga ativa do cadastro.'); return {sets: {alloy: a.name}, meta: {alloyMaterialId: a.material_id}}; }
    case 'characteristic': { const s = clean(value); if (s.length > 300) throw Error('Característica: no máximo 300 caracteres.'); return {sets: {characteristic: s}, meta: {}}; }
    case 'location': { const g = parseDrawer(value); if ('error' in g) throw Error('Gaveta: ' + g.error); return {sets: {location: g.code}, meta: {}}; }
  }
  throw Error('Campo inválido.');
}
async function resolveLotField(d: any, field: string, value: any, time: string): Promise<Record<string, any>> {
  switch (field) {
    case 'arrived': {
      const v = clean(value);
      if (!isCalendarDate(v)) throw Error('Data de entrada inválida: use o formato AAAA-MM-DD.');
      if (v > dateInSaoPaulo(time)) throw Error('Data de entrada não pode ser futura.');
      return {arrived: v};
    }
    case 'client': { const c = await activeRow(d, 'catalog_clients', value, 'Cliente: selecione um cliente / proprietário ativo do cadastro.'); return {client: c.name, owner: c.owner}; }
    case 'nf': { const v = clean(value); if (!v) throw Error('Nota: informe o número da nota fiscal.'); if (v.length > 300) throw Error('Nota: no máximo 300 caracteres.'); return {nf: v}; }
    case 'report': { const v = clean(value); if (v.length > 300) throw Error('Nº relatório: no máximo 300 caracteres.'); return {report: v}; }
  }
  throw Error('Campo inválido.');
}
// Material e liga precisam continuar compatíveis (a liga pertence ao material, como na entrada).
async function checkAlloy(d: any, it: any, sets: Record<string, any>, meta: Record<string, any>) {
  if (!('material' in sets) && !('alloy' in sets)) return;
  const materialId = meta.materialId ?? (await d.prepare('SELECT id FROM catalog_materials WHERE name=?').bind(it.material).first())?.id;
  if (!materialId) throw Error(`O material atual (${it.material}) não está no cadastro: corrija o material junto com a liga.`);
  if (meta.alloyMaterialId !== undefined) { if (meta.alloyMaterialId !== materialId) throw Error('Liga: a liga escolhida não pertence ao material.'); return; }
  const ok = await d.prepare('SELECT id FROM catalog_alloys WHERE material_id=? AND name=?').bind(materialId, it.alloy).first();
  if (!ok) throw Error(`A liga atual (${it.alloy}) não pertence ao novo material: escolha também a liga.`);
}

function changesFor(member: any, lotId: string, before: any, sets: Record<string, any>, scope: 'item' | 'lote'): Change[] {
  return Object.keys(sets).filter(k => fmt(before[k]) !== fmt(sets[k])).map(k => ({item_id: member.id, lot_id: lotId, field: k, scope,
    old_value: fmt(before[k]), new_value: fmt(sets[k]), affects_label: LABEL_FIELDS.includes(k) ? 1 : 0}));
}
function auditStatements(d: any, op: string, changes: Change[], kind: string, reason: string | null, actor: string, time: string) {
  return changes.map(c => d.prepare('INSERT INTO item_changes(id,operation_id,item_id,lot_id,field,scope,old_value,new_value,kind,affects_label,reason,actor,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(uid(), op, c.item_id, c.lot_id, c.field, c.scope, c.old_value, c.new_value, kind, c.affects_label, reason, actor, time));
}
// UPDATE com o valor visto (exceto derivados) e as travas; exige exatamente 1 linha.
function guardedUpdate(d: any, table: 'items' | 'lots', id: string, before: any, sets: Record<string, any>, guards: string[], guardArgs: any[] = []) {
  const cols = Object.keys(sets), seen = cols.filter(k => !DERIVED.has(k));
  return d.prepare(`UPDATE ${table} SET ${cols.map(k => k + '=?').join(', ')} WHERE id=?${seen.map(k => ` AND ${k}=?`).join('')}${guards.map(g => ' AND ' + g).join('')}`)
    .bind(...cols.map(k => sets[k]), id, ...seen.map(k => before[k]), ...guardArgs).expect(1);
}
function summary(parts: string[]) {
  return parts.length <= 6 ? parts.join(' · ') : parts.slice(0, 6).join(' · ') + ` · +${parts.length - 6} alteração(ões)`;
}
const describe = (before: any, sets: Record<string, any>) => Object.keys(sets).filter(k => !DERIVED.has(k))
  .map(k => `${FIELD_NAMES[k]}: ${show(before[k])} → ${show(sets[k])}`);

// ---------- edit_item: uma ou várias células (colagem), tudo ou nada.
async function editItems(d: any, p: any, time: string, actor: string, op: string): Promise<Mutation> {
  const list = Array.isArray(p.changes) ? p.changes : [];
  if (!list.length) throw Error('Nenhuma alteração enviada.');
  if (list.length > MAX_CHANGES) throw Error(`No máximo ${MAX_CHANGES} células por vez.`);
  const byItem = new Map<string, Map<string, any>>();
  for (const c of list) {
    const field = clean(c?.field), itemId = clean(c?.itemId);
    if (!EDITABLE_FIELDS.includes(field)) throw Error(`${FIELD_NAMES[field] ?? (field || 'Campo')}: ${editLock({}, field, {} as EditContext)}`);
    const fields = byItem.get(itemId) ?? new Map();
    if (fields.has(field)) throw Error('A mesma célula foi enviada duas vezes.');
    fields.set(field, c); byItem.set(itemId, fields);
  }
  const statements: any[] = [], changes: Change[] = [], parts: string[] = [];
  const lotEdits = new Map<string, {lot: any; sets: Record<string, any>; guards: string[]; via: string}>();
  let primary = '';
  for (const [itemId, fields] of byItem) {
    const {it, lot, ctx} = await load(d, itemId);
    primary ||= it.id;
    const sets: Record<string, any> = {}, meta: Record<string, any> = {};
    let physical = false, dims = false;
    for (const [field, c] of fields) {
      const lock = editLock(it, field, ctx);
      if (lock) throw Error(`${ref(it)} · ${FIELD_NAMES[field]}: ${lock}`);
      if (LOT_EDIT_FIELDS.includes(field)) {
        checkExpected(it, field, lot[field], c);
        const v = await resolveLotField(d, field, c.value, time);
        if (Object.keys(v).every(k => fmt(v[k]) === fmt(lot[k]))) continue;
        let e = lotEdits.get(lot.id);
        if (!e) { e = {lot, sets: {}, guards: [], via: it.id}; lotEdits.set(lot.id, e); }
        if (field in e.sets) {   // colagem com chapas do mesmo lote: o mesmo valor é aceito uma vez; valores diferentes, não
          if (Object.keys(v).every(k => fmt(v[k]) === fmt(e!.sets[k]))) continue;
          throw Error(`${FIELD_NAMES[field]}: chapas do mesmo lote receberam valores diferentes. O campo é do lote: informe um único valor.`);
        }
        Object.assign(e.sets, v);
        if (field === 'client') e.guards.push(NO_RETURN_FLOW);
        if (field === 'nf') e.guards.push(NO_RETURNED);
        continue;
      }
      checkExpected(it, field, it[field], c);
      const r = await resolveItemField(d, field, c.value);
      if (fmt(r.sets[field]) === fmt(it[field])) continue;   // célula sem mudança (comum na colagem)
      Object.assign(sets, r.sets); Object.assign(meta, r.meta);
      if (PHYSICAL_FIELDS.includes(field)) physical = true;
      if (field === 'width' || field === 'height') dims = true;
    }
    await checkAlloy(d, it, sets, meta);
    if (dims) sets.area = Number(sets.width ?? it.width) * Number(sets.height ?? it.height);
    if (!Object.keys(sets).length) continue;
    statements.push(guardedUpdate(d, 'items', it.id, it, sets, [ACTIVE, ...(physical ? [NO_LINKS] : []), ...(dims ? [NO_CONTOUR] : [])]));
    changes.push(...changesFor(it, it.lot_id, it, sets, 'item'));
    parts.push(...describe(it, sets));
  }
  const needConfirmation: string[] = [];
  for (const e of lotEdits.values()) {
    const members = await lotMembers(d, e.lot.id);
    if (members.length > 1) needConfirmation.push(...members.map((m: any) => m.id));
    statements.push(guardedUpdate(d, 'lots', e.lot.id, e.lot, e.sets,
      [...e.guards, "EXISTS (SELECT 1 FROM items x WHERE x.id=? AND x.status='stored' AND x.quantity>0)"], [e.via]));
    for (const m of members) changes.push(...changesFor(m, e.lot.id, e.lot, e.sets, 'lote'));
    parts.push(...describe(e.lot, e.sets).map(s => `Lote (${members.length} registro(s)) · ${s}`));
  }
  if (needConfirmation.length) checkConfirmation(p.confirmAffected, needConfirmation, 'Esta correção do lote');
  if (!statements.length) throw Error('Nenhuma alteração: os valores já são esses.');
  const affected = new Set(changes.map(c => c.item_id)).size;
  return {statements: [...statements, ...auditStatements(d, op, changes, 'edicao', null, actor, time)],
    description: (affected > 1 ? `Edição na planilha (${affected} registros) · ` : 'Edição na planilha · ') + summary(parts), itemId: primary};
}

// ---------- adjust_quantity: ajuste de inventário individual, com justificativa. Reservas e consumo não mudam.
async function adjustQuantity(d: any, p: any, time: string, actor: string, op: string): Promise<Mutation> {
  const reason = reasonOf(p);
  const {it} = await load(d, p.itemId);
  if (it.status !== 'stored' || Number(it.quantity) <= 0) throw Error(`${ref(it)}: material consumido ou devolvido não pode ser ajustado.`);
  checkExpected(it, 'quantity', it.quantity, p);
  const q = Number(p.quantity);
  if (!Number.isInteger(q) || q < 1 || q > 100000) throw Error('Quantidade inválida: informe um número inteiro a partir de 1.');
  if (q === Number(it.quantity)) throw Error('Nenhuma alteração: a quantidade já é essa.');
  if (q < Number(it.reserved)) throw Error(`A quantidade não pode ficar abaixo do reservado (${it.reserved} chapa(s) em planos de corte).`);
  if (it.parent_id && it.return_id) {   // retalho: mesma regra da conferência da sobra e da auditoria (retalho_area)
    const r = await d.prepare(`SELECT r.quantity AS qtd, m.area AS area,
        (SELECT COALESCE(sum(x.quantity), 0) FROM reservations x WHERE x.item_id=? AND x.status='cut') AS cortado
      FROM returns t JOIN reservations r ON r.id=t.reservation_id JOIN items m ON m.id=? WHERE t.id=?`).bind(it.id, it.parent_id, it.return_id).first();
    if (r && Number(it.area) * (q + Number(r.cortado)) > Number(r.area) * Number(r.qtd) + 0.001)
      throw Error('A área total do retalho não pode superar a área das chapas cortadas que o originaram.');
  }
  const change: Change = {item_id: it.id, lot_id: it.lot_id, field: 'quantity', scope: 'item', old_value: fmt(it.quantity), new_value: fmt(q), affects_label: 0};
  return {statements: [
    d.prepare("UPDATE items SET quantity=? WHERE id=? AND quantity=? AND status='stored' AND reserved<=?").bind(q, it.id, it.quantity, q).expect(1),
    ...auditStatements(d, op, [change], 'ajuste_quantidade', reason, actor, time)],
  description: `Ajuste de inventário · Qtd: ${it.quantity} → ${q} · Justificativa: ${reason}`, itemId: it.id};
}

// ---------- admin_correction: espessura, medidas, material ou liga de material com vínculos. Espessura, material e liga
// corrigidos na chapa-mãe valem também para todos os retalhos derivados (mesma transação, auditoria em cada um).
async function adminCorrection(d: any, p: any, time: string, actor: string, op: string): Promise<Mutation> {
  const reason = reasonOf(p);
  const {it} = await load(d, p.itemId);
  const list = Array.isArray(p.changes) ? p.changes : [];
  if (!list.length) throw Error('Nenhuma correção enviada.');
  const sets: Record<string, any> = {}, meta: Record<string, any> = {}, seen = new Set<string>();
  for (const c of list) {
    const field = clean(c?.field), lock = correctionLock(it, field);
    if (lock) throw Error(`${ref(it)} · ${FIELD_NAMES[field] ?? (field || 'Campo')}: ${lock}`);
    if (seen.has(field)) throw Error('O mesmo campo foi enviado duas vezes.');
    seen.add(field);
    checkExpected(it, field, it[field], c);
    const r = await resolveItemField(d, field, c.value);
    if (fmt(r.sets[field]) === fmt(it[field])) continue;
    Object.assign(sets, r.sets); Object.assign(meta, r.meta);
  }
  await checkAlloy(d, it, sets, meta);
  const dims = 'width' in sets || 'height' in sets;
  if (dims) sets.area = Number(sets.width ?? it.width) * Number(sets.height ?? it.height);
  if (!Object.keys(sets).length) throw Error('Nenhuma alteração: os valores já são esses.');
  const propagated = Object.fromEntries(Object.entries(sets).filter(([k]) => PROPAGATED_FIELDS.includes(k) || (k === 'density' && 'material' in sets)));
  const descendants = Object.keys(propagated).length ? await descendantsOf(d, it.id) : [];
  // Os retalhos precisam estar iguais à chapa-mãe antes da correção (é o que a auditoria exige): divergência não é escondida.
  for (const x of descendants) for (const k of Object.keys(propagated)) if (!DERIVED.has(k) && fmt(x[k]) !== fmt(it[k]))
    throw Error(`${ref(x)} está com ${FIELD_NAMES[k]} diferente da chapa-mãe (${show(x[k])} × ${show(it[k])}): nada foi alterado. Revise os registros antes da correção.`);
  checkConfirmation(p.confirmAffected, [it.id, ...descendants.map((x: any) => x.id)], 'Esta correção administrativa');
  // Sobra em conferência geraria um retalho novo fora da correção: conclua a conferência antes.
  const targets = [it, ...descendants];
  const pending = await d.prepare(`SELECT count(*) AS n FROM returns WHERE status IN ('pending','not_expected') AND item_id IN (${targets.map(() => '?').join(',')})`)
    .bind(...targets.map((x: any) => x.id)).first();
  if (Number(pending.n) > 0) throw Error('Há sobra deste material (ou de um retalho dele) aguardando conferência: conclua a conferência antes da correção administrativa.');
  // Reservado, quantidade e número de retalhos lidos são repetidos no WHERE de cada registro: um corte ou um retalho
  // novo entre a leitura e a gravação desfaz a correção inteira (nenhum retalho fica com o valor antigo).
  const directChildren = Number((await d.prepare('SELECT count(*) AS n FROM items WHERE parent_id=?').bind(it.id).first()).n);
  const children = (x: any) => (x.id === it.id ? directChildren : descendants.filter((y: any) => y.parent_id === x.id).length);
  const stable = (x: any) => ({guards: ["status='stored'", 'reserved=?', 'quantity=?', '(SELECT count(*) FROM items c WHERE c.parent_id=items.id)=?'], args: [x.reserved, x.quantity, children(x)]});
  const s0 = stable(it);
  const statements = [guardedUpdate(d, 'items', it.id, it, sets, [...s0.guards, ...(dims ? [NO_CONTOUR] : [])], s0.args)];
  const changes = changesFor(it, it.lot_id, it, sets, 'item');
  for (const x of descendants) {
    const s = stable(x);
    statements.push(guardedUpdate(d, 'items', x.id, x, propagated, s.guards.slice(1), s.args));
    changes.push(...changesFor(x, x.lot_id, x, propagated, 'item'));
  }
  const scope = descendants.length ? ` · ${1 + descendants.length} registro(s): chapa e ${descendants.length} retalho(s)` : '';
  return {statements: [...statements, ...auditStatements(d, op, changes, 'correcao_administrativa', reason, actor, time)],
    description: `Correção administrativa · ${summary(describe(it, sets))}${scope} · Justificativa: ${reason}`, itemId: it.id};
}

// ---------- label_replaced: a etiqueta física foi trocada pela versão atual (só quando há versão pendente).
async function labelReplaced(d: any, p: any): Promise<Mutation> {
  const {it} = await load(d, p.itemId);
  const s = await readLabelStatus(d, it.id);
  if (!s.pending) throw Error('Não há etiqueta pendente de substituição para este material.');
  return {statements: [], description: `Etiqueta física substituída · versão ${s.version}`, itemId: it.id};
}

export async function editMutation(d: any, type: string, p: any, time: string, actor: string, op: string): Promise<Mutation> {
  if (type === 'edit_item') return editItems(d, p, time, actor, op);
  if (type === 'adjust_quantity') return adjustQuantity(d, p, time, actor, op);
  if (type === 'admin_correction') return adminCorrection(d, p, time, actor, op);
  if (type === 'label_replaced') return labelReplaced(d, p);
  throw Error('Operação inválida.');
}

// Prévia para a tela: travas de cada campo e registros que a gravação vai alterar (a confirmação usa esta lista).
export async function editImpact(d: any, itemId: unknown, fields: string[], mode: 'edicao' | 'correcao') {
  const {it, ctx} = await load(d, itemId);
  const locks = Object.fromEntries(fields.map(f => [f, mode === 'correcao' ? correctionLock(it, f) : editLock(it, f, ctx)]));
  let affected = [it];
  if (mode === 'edicao' && fields.some(f => LOT_EDIT_FIELDS.includes(f))) affected = await lotMembers(d, it.lot_id);
  if (mode === 'correcao' && fields.some(f => PROPAGATED_FIELDS.includes(f))) affected = [it, ...await descendantsOf(d, it.id)];
  return {itemId: it.id, lotId: it.lot_id, mode, fields, locks,
    requiresConfirmation: mode === 'correcao' || affected.length > 1,
    affected: affected.map((x: any) => ({id: x.id, role: x.id === it.id ? 'selecionado' : x.parent_id ? 'retalho' : 'chapa original',
      kind: x.kind, parentId: x.parent_id, status: x.status, quantity: x.quantity, reserved: x.reserved, location: x.location,
      material: x.material, alloy: x.alloy, thickness: x.thickness}))};
}
