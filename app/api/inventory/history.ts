// Histórico de edições da planilha do estoque (tabela item_changes, migração 0003) — SOMENTE LEITURA.
// Sempre pelo identificador da chapa (item_id) e pela coluna da planilha, nunca pela posição da linha.
// Campos do lote (data, cliente, NF, relatório) são lidos pelo lot_id: uma correção de lote aparece uma vez,
// com a lista das chapas/retalhos afetados (mesmo operation_id). Alterações anteriores à migração 0003 não
// têm valor anterior/novo registrado: o histórico completo da chapa mostra só as movimentações que existem.
// Funciona igual em SQLite e PostgreSQL (mesma interface prepare/bind/snapshot de service.ts).

export const LOT_FIELDS = ['arrived', 'client', 'owner', 'nf', 'report'];

// Coluna da planilha (chaves de stock-desktop.tsx) -> campos gravados em item_changes que mudam o que ela mostra.
export const COLUMN_FIELDS: Record<string, string[]> = {
  arrived: ['arrived'], client: ['client', 'owner'],
  thickness: ['thickness'], width: ['width', 'area'], height: ['height', 'area'],
  quantity: ['quantity'], kg: ['thickness', 'width', 'height', 'area', 'quantity', 'material', 'density'],
  material: ['material', 'density'], alloy: ['alloy'], characteristic: ['characteristic'],
  nf: ['nf'], report: ['report'], location: ['location'],
  // Somente leitura na planilha (preenchida pela confirmação do corte): não tem edições.
  usage_date: [],
};

export type ChangeEntry = {
  operationId: string; field: string; scope: 'item' | 'lote'; oldValue: string | null; newValue: string | null;
  kind: string; reason: string | null; actor: string; created: string; affectsLabel: boolean;
  affectedItems: string[];   // chapas/retalhos alterados na mesma operação (lote: todos os do lote naquele momento)
  eventDescription: string | null;
};

const placeholders = (n: number) => Array(n).fill('?').join(',');

// Agrupa as linhas por (operação, campo): uma correção de lote vira uma entrada com todos os itens afetados.
function group(rows: any[], events: any[]): ChangeEntry[] {
  const description = new Map(events.map(e => [e.operation_id, e.description]));
  const byKey = new Map<string, ChangeEntry>();
  for (const r of rows) {
    const key = r.operation_id + '\u0000' + r.field;
    const entry = byKey.get(key);
    if (entry) { if (!entry.affectedItems.includes(r.item_id)) entry.affectedItems.push(r.item_id); continue; }
    byKey.set(key, {operationId: r.operation_id, field: r.field, scope: r.scope, oldValue: r.old_value, newValue: r.new_value,
      kind: r.kind, reason: r.reason, actor: r.actor, created: r.created, affectsLabel: Number(r.affects_label) === 1,
      affectedItems: [r.item_id], eventDescription: description.get(r.operation_id) ?? null});
  }
  return [...byKey.values()].sort((a, b) => b.created.localeCompare(a.created) || a.operationId.localeCompare(b.operationId) || a.field.localeCompare(b.field));
}

async function itemOrFail(d: any, itemId: string) {
  const item = await d.prepare('SELECT id, lot_id FROM items WHERE id=?').bind(String(itemId ?? '')).first();
  if (!item) throw Error('Material não encontrado.');
  return item;
}

async function changesFor(d: any, item: any, fields: string[]): Promise<any[]> {
  const itemFields = fields.filter(f => !LOT_FIELDS.includes(f)), lotFields = fields.filter(f => LOT_FIELDS.includes(f));
  const parts: string[] = [], args: any[] = [];
  if (itemFields.length) { parts.push(`(item_id=? AND scope='item' AND field IN (${placeholders(itemFields.length)}))`); args.push(item.id, ...itemFields); }
  if (lotFields.length) { parts.push(`(lot_id=? AND scope='lote' AND field IN (${placeholders(lotFields.length)}))`); args.push(item.lot_id, ...lotFields); }
  if (!parts.length) return [];
  const [changes] = await d.snapshot([d.prepare(`SELECT * FROM item_changes WHERE ${parts.join(' OR ')} ORDER BY created DESC, id`).bind(...args)]);
  return changes.results;
}

async function eventsFor(d: any, operationIds: string[]) {
  if (!operationIds.length) return [];
  const [events] = await d.snapshot([d.prepare(`SELECT operation_id, description FROM events WHERE operation_id IN (${placeholders(operationIds.length)})`).bind(...operationIds)]);
  return events.results;
}

// "Histórico de edições desta célula": chapa + coluna da planilha.
export async function readCellHistory(d: any, itemId: string, column: string) {
  const fields = COLUMN_FIELDS[column];
  if (!fields) throw Error('Coluna inválida.');
  const item = await itemOrFail(d, itemId);
  const rows = await changesFor(d, item, fields);
  const changes = group(rows, await eventsFor(d, [...new Set(rows.map(r => String(r.operation_id)))]));
  return {itemId: item.id, lotId: item.lot_id, column, fields, changes};
}

// Etiqueta: versão = 1 + operações que mudaram dados impressos; pendente = houve mudança depois da última troca
// registrada ("Etiqueta física substituída"). O código de rastreio impresso é sempre o id da chapa.
const labelStatus = (itemId: string, n: any, lastChange: string | null, lastReplaced: string | null) =>
  ({itemId, version: 1 + Number(n ?? 0), lastChange, lastReplaced, pending: !!lastChange && (!lastReplaced || lastReplaced < lastChange)});
export async function readLabelStatus(d: any, itemId: string) {
  const [c, e] = await d.snapshot([
    d.prepare('SELECT count(DISTINCT operation_id) AS n, max(created) AS last FROM item_changes WHERE item_id=? AND affects_label=1').bind(itemId),
    d.prepare("SELECT max(created) AS last FROM events WHERE item_id=? AND type='label_replaced'").bind(itemId)]);
  return labelStatus(itemId, c.results[0]?.n, c.results[0]?.last ?? null, e.results[0]?.last ?? null);
}
// Todos os itens que já tiveram dados da etiqueta alterados (para o aviso na planilha).
export async function readLabelStatuses(d: any) {
  const [c, e] = await d.snapshot([
    d.prepare('SELECT item_id, count(DISTINCT operation_id) AS n, max(created) AS last FROM item_changes WHERE affects_label=1 GROUP BY item_id'),
    d.prepare("SELECT item_id, max(created) AS last FROM events WHERE type='label_replaced' GROUP BY item_id")]);
  const replaced = new Map(e.results.map((r: any) => [r.item_id, r.last]));
  return c.results.map((r: any) => labelStatus(r.item_id, r.n, r.last, (replaced.get(r.item_id) as string) ?? null));
}

// "Histórico completo da chapa": todas as edições (do item e do lote) e todas as movimentações que existem.
export async function readItemHistory(d: any, itemId: string) {
  const item = await itemOrFail(d, itemId);
  const rows = await changesFor(d, item, [...new Set(Object.values(COLUMN_FIELDS).flat())]);
  const [events] = await d.snapshot([d.prepare('SELECT * FROM events WHERE item_id=? ORDER BY created DESC, id').bind(item.id)]);
  const changes = group(rows, await eventsFor(d, [...new Set(rows.map(r => String(r.operation_id)))]));
  return {itemId: item.id, lotId: item.lot_id, changes, events: events.results};
}
