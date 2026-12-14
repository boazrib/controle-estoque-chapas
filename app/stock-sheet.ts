// Planilha do estoque — lógica pura (sem React e sem banco): colunas, travas por célula, leitura do que foi digitado
// ou colado, plano de gravação (o mesmo para uma célula e para uma colagem) e projeção de peso por gaveta.
// As regras de verdade ficam no servidor (api/inventory/edit-service.ts); aqui elas só são antecipadas, com as mesmas
// funções de edit-rules.ts, para mostrar cadeados e a prévia antes de enviar.
import {drawerKey, parseDrawer, unitWeight, DRAWER_LIMIT_KG} from './core';
import {EDITABLE_FIELDS, FIELD_NAMES, LOT_EDIT_FIELDS, editLock, isCalendarDate, isStoredWithBalance, type EditContext} from './edit-rules';

export type Editor = 'date' | 'client' | 'thickness' | 'material' | 'alloy' | 'number' | 'text' | 'drawer' | 'quantity' | null;
export type SheetColumn = {key: string; title: string; field: string | null; editor: Editor};

// A ordem acompanha a planilha da fábrica (as 14 primeiras colunas) — não alterar.
export const SHEET_COLUMNS: SheetColumn[] = [
  {key: 'arrived', title: 'Data', field: 'arrived', editor: 'date'},
  {key: 'client', title: 'Cliente / proprietário', field: 'client', editor: 'client'},
  {key: 'thickness', title: 'Esp. mm', field: 'thickness', editor: 'thickness'},
  {key: 'width', title: 'Comp. mm', field: 'width', editor: 'number'},
  {key: 'height', title: 'Larg. mm', field: 'height', editor: 'number'},
  {key: 'quantity', title: 'Qtd.', field: 'quantity', editor: 'quantity'},
  {key: 'kg', title: 'Peso kg', field: null, editor: null},
  {key: 'material', title: 'Material', field: 'material', editor: 'material'},
  {key: 'alloy', title: 'Liga', field: 'alloy', editor: 'alloy'},
  {key: 'characteristic', title: 'Característica', field: 'characteristic', editor: 'text'},
  {key: 'nf', title: 'Nota fiscal', field: 'nf', editor: 'text'},
  {key: 'report', title: 'Nº relatório de entrada', field: 'report', editor: 'text'},
  {key: 'location', title: 'Gaveta', field: 'location', editor: 'drawer'},
  {key: 'usage_date', title: 'Data de utilização', field: null, editor: null},
  {key: 'kind', title: 'Tipo', field: null, editor: null},
  {key: 'state', title: 'Status', field: null, editor: null},
  {key: 'plan', title: 'Plano de corte', field: null, editor: null},
  {key: 'op', title: 'OP', field: null, editor: null},
  {key: 'id', title: 'Código / rastreio', field: null, editor: null},
];
export const PHYSICAL_COLUMNS = ['thickness', 'width', 'height', 'material', 'alloy'];

const READ_ONLY: Record<string, string> = {
  kg: 'Peso calculado (medidas × espessura × densidade × quantidade): somente consulta.',
  usage_date: 'A data de utilização é preenchida somente pela confirmação do corte.',
  kind: 'Tipo definido na entrada: somente consulta.', state: 'Status resultante das operações: somente consulta.',
  plan: 'Plano de corte: somente consulta (gerenciado em Planos e cortes).', op: 'OP: somente consulta (gerenciada em Planos e cortes).',
  id: 'Código de rastreio: imutável. Pode ser consultado e copiado.',
};

// Vínculos de cada item, calculados com os dados que a tela já carregou (mesma definição usada pelo servidor).
export function sheetContext(items: any[], reservations: any[], returns: any[]) {
  const active = new Map<string, number>(), cut = new Map<string, number>(), children = new Map<string, number>();
  for (const r of reservations) {
    if (r.status === 'reserved') active.set(r.item_id, (active.get(r.item_id) || 0) + 1);
    if (r.status === 'cut') cut.set(r.item_id, (cut.get(r.item_id) || 0) + 1);
  }
  const lotOf = new Map(items.map(i => [i.id, i.lot_id]));
  const flow = new Set<string>(), returned = new Set<string>();
  for (const i of items) {
    if (i.parent_id) children.set(i.parent_id, (children.get(i.parent_id) || 0) + 1);
    if (i.destination === 'return' || i.status === 'returned') flow.add(i.lot_id);
    if (i.status === 'returned') returned.add(i.lot_id);
  }
  for (const t of returns) if (['pending', 'not_expected'].includes(t.status) && lotOf.has(t.item_id)) flow.add(lotOf.get(t.item_id));
  return (item: any): EditContext => ({activeReservations: active.get(item.id) || 0, cutReservations: cut.get(item.id) || 0,
    children: children.get(item.id) || 0, lotHasReturnFlow: flow.has(item.lot_id), lotHasReturned: returned.has(item.lot_id)});
}

// Motivo do cadeado da célula, ou null se ela pode ser editada direto na planilha.
export function cellLock(item: any, column: SheetColumn, ctx: EditContext): string | null {
  if (!column.field) return READ_ONLY[column.key] ?? 'Somente consulta.';
  return editLock(item, column.field, ctx);
}
// Valor guardado no banco (é o "valor visto" enviado ao servidor).
export const storedValue = (item: any, lot: any, field: string) => (LOT_EDIT_FIELDS.includes(field) ? lot?.[field] : item?.[field]);

// ---------- leitura do que foi digitado ou colado
const fold = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
// Números como no Excel em português: "1.234,5", "1234,5", "1234.5" e "6,35" valem; "1.234" é mil duzentos e trinta e quatro.
export function parseNumber(text: string): number | null {
  let t = String(text ?? '').trim().replace(/\s/g, '').replace(/mm$/i, '');
  if (!t) return null;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
// "28/10/2026", "28/10/26" e "2026-10-28" -> "2026-10-28".
export function parseDate(text: string): string | null {
  const t = String(text ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return isCalendarDate(t) ? t : null;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(t);
  if (!m) return null;
  const v = `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return isCalendarDate(v) ? v : null;
}

export type Catalogs = {clients: any[]; materials: any[]; alloys: any[]; thicknesses: any[]};
type Parsed = {ok: true; value: any; same: boolean; shown: string} | {ok: false; error: string};
const active = (list: any[]) => list.filter(x => Number(x.active) === 1 || x.active === true);
export const materialIdByName = (catalogs: Catalogs, name: string) => catalogs.materials.find(m => fold(m.name) === fold(name))?.id ?? null;

// Converte o texto de uma célula no valor que o servidor espera (id do cadastro ou texto/número), e diz se mudou.
// materialName: o material da chapa depois desta mesma gravação (para a liga colada junto com o material).
export function parseCell(column: SheetColumn, text: string, item: any, lot: any, catalogs: Catalogs, materialName?: string): Parsed {
  const field = column.field!, current = storedValue(item, lot, field), raw = String(text ?? '');
  switch (column.editor) {
    case 'date': {
      const v = parseDate(raw);
      if (!v) return {ok: false, error: 'Data inválida: use DD/MM/AAAA.'};
      return {ok: true, value: v, same: v === current, shown: v.split('-').reverse().join('/')};
    }
    case 'client': {
      const c = active(catalogs.clients).find(x => fold(x.name) === fold(raw));
      if (!c) return {ok: false, error: `Cliente "${raw.trim()}" não encontrado entre os cadastros ativos.`};
      return {ok: true, value: c.id, same: c.name === lot?.client && c.owner === lot?.owner, shown: c.name};
    }
    case 'thickness': {
      const n = parseNumber(raw), t = n === null ? null : active(catalogs.thicknesses).find(x => Math.abs(Number(x.value) - n) < 1e-9);
      if (!t) return {ok: false, error: `Espessura "${raw.trim()}" não encontrada entre os cadastros ativos.`};
      return {ok: true, value: t.id, same: Number(t.value) === Number(current), shown: String(t.value).replace('.', ',')};
    }
    case 'material': {
      const m = active(catalogs.materials).find(x => fold(x.name) === fold(raw));
      if (!m) return {ok: false, error: `Material "${raw.trim()}" não encontrado entre os cadastros ativos.`};
      return {ok: true, value: m.id, same: m.name === current, shown: m.name};
    }
    case 'alloy': {
      const mid = materialIdByName(catalogs, materialName ?? item.material);
      const a = active(catalogs.alloys).find(x => x.material_id === mid && fold(x.name) === fold(raw));
      if (!a) return {ok: false, error: `Liga "${raw.trim()}" não encontrada entre as ligas ativas de ${materialName ?? item.material}.`};
      return {ok: true, value: a.id, same: a.name === current, shown: a.name};
    }
    case 'number': {
      const n = parseNumber(raw);
      if (n === null || n <= 0) return {ok: false, error: `${FIELD_NAMES[field]}: informe um número positivo, em milímetros.`};
      return {ok: true, value: String(n), same: n === Number(current), shown: n.toLocaleString('pt-BR')};
    }
    case 'drawer': {
      const g = parseDrawer(raw);
      if ('error' in g) return {ok: false, error: g.error};
      return {ok: true, value: g.code, same: g.code === current, shown: g.code};
    }
    case 'text': {
      const v = raw.trim().replace(/\s+/g, ' ');
      if (field === 'nf' && !v) return {ok: false, error: 'Nota: informe o número da nota fiscal.'};
      if (v.length > 300) return {ok: false, error: `${FIELD_NAMES[field]}: no máximo 300 caracteres.`};
      return {ok: true, value: v, same: v === String(current ?? ''), shown: v || '—'};
    }
  }
  return {ok: false, error: 'Somente consulta.'};
}

// ---------- copiar e colar (formato do Excel: tabulação entre colunas, quebra de linha entre linhas)
export function toTsv(matrix: string[][]) {
  const cell = (v: string) => (/[\t\n\r"]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  return matrix.map(r => r.map(cell).join('\t')).join('\r\n');
}
export function parseTsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cur = '', quoted = false, i = 0;
  const s = String(text ?? '').replace(/\r\n?/g, '\n');
  for (; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"' && cur === '') quoted = true;
    else if (ch === '\t') { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  while (rows.length && rows[rows.length - 1].every(c => c === '')) rows.pop();   // Excel termina com uma linha vazia
  return rows;
}

// ---------- plano de gravação (uma célula ou uma colagem)
export type CellStatus = 'valida' | 'sem-mudanca' | 'ignorada' | 'bloqueada' | 'invalida';
export type PlannedCell = {row: number; col: number; itemId: string | null; column: string; text: string; status: CellStatus; message: string;
  from?: string; to?: string};
export type Plan = {cells: PlannedCell[]; changes: {itemId: string; field: string; expected: any; value: any}[];
  confirmAffected: string[]; lots: {lotId: string; nf: string; fields: string[]; members: {id: string; role: string; location: string}[]}[];
  warnings: string[]; counts: Record<CellStatus, number>; canSave: boolean};
type PlanInput = {matrix: string[][]; rowIndex: number; colIndex: number; rows: {item: any; lot: any}[]; columns: SheetColumn[];
  items: any[]; catalogs: Catalogs; ctxFor: (item: any) => EditContext; maxChanges?: number; single?: boolean};
const showStored = (column: SheetColumn, item: any, lot: any) => {
  const v = storedValue(item, lot, column.field!);
  if (v === null || v === undefined || v === '') return '—';
  if (column.editor === 'date') return String(v).split('-').reverse().join('/');
  if (typeof v === 'number') return v.toLocaleString('pt-BR');
  return String(v);
};

export function planChanges({matrix, rowIndex, colIndex, rows, columns, items, catalogs, ctxFor, maxChanges = 500, single = false}: PlanInput): Plan {
  const cells: PlannedCell[] = [];
  const byLotField = new Map<string, PlannedCell[]>();
  matrix.forEach((line, r) => line.forEach((text, c) => {
    const row = rows[rowIndex + r], column = columns[colIndex + c];
    const base = {row: rowIndex + r, col: colIndex + c, itemId: row?.item.id ?? null, column: column?.key ?? '', text};
    if (!row) return cells.push({...base, status: 'ignorada', message: 'Além da última linha mostrada.'});
    if (!column) return cells.push({...base, status: 'ignorada', message: 'Além da última coluna.'});
    if (column.editor === 'quantity') return cells.push({...base, status: 'ignorada', message: 'Qtd. não é aceita na colagem: use o ajuste individual, com justificativa.'});
    if (!column.field || !EDITABLE_FIELDS.includes(column.field)) return cells.push({...base, status: 'ignorada', message: READ_ONLY[column.key] ?? 'Somente consulta.'});
    // Na colagem, célula vazia nunca apaga nada; digitando numa célula só, apagar Característica ou Nº relatório é permitido.
    if (!String(text).trim() && !(single && (column.field === 'characteristic' || column.field === 'report'))) return cells.push({...base, status: 'ignorada', message: 'Célula vazia (nada é apagado).'});
    const lock = editLock(row.item, column.field, ctxFor(row.item));
    if (lock) return cells.push({...base, status: 'bloqueada', message: lock});
    // A liga colada na mesma linha que um material novo é conferida contra o material novo.
    let materialName: string | undefined;
    if (column.field === 'alloy') {
      const mc = cells.find(x => x.row === base.row && x.column === 'material' && x.status === 'valida');
      if (mc) materialName = mc.to;
    }
    const p = parseCell(column, text, row.item, row.lot, catalogs, materialName);
    if (!p.ok) return cells.push({...base, status: 'invalida', message: p.error});
    if (p.same) return cells.push({...base, status: 'sem-mudanca', message: 'Valor igual ao atual.'});
    const cell: PlannedCell = {...base, status: 'valida', message: '', from: showStored(column, row.item, row.lot), to: p.shown};
    (cell as any).value = p.value;
    cells.push(cell);
    if (LOT_EDIT_FIELDS.includes(column.field)) {
      const k = row.item.lot_id + '\u0000' + column.field;
      byLotField.set(k, [...(byLotField.get(k) ?? []), cell]);
    }
  }));
  // Material novo sem a liga certa: a liga atual precisa pertencer ao material novo (como no servidor).
  for (const mc of cells.filter(x => x.column === 'material' && x.status === 'valida')) {
    const row = rows[mc.row];
    if (cells.some(x => x.row === mc.row && x.column === 'alloy' && x.status === 'valida')) continue;
    const mid = materialIdByName(catalogs, mc.to!);
    if (!catalogs.alloys.some(a => a.material_id === mid && a.name === row.item.alloy))
      Object.assign(mc, {status: 'invalida', message: `A liga atual (${row.item.alloy}) não pertence a ${mc.to}: cole ou escolha também a liga.`});
  }
  // Campo do lote em chapas do mesmo lote: um único valor (aplicado uma vez).
  for (const group of byLotField.values()) {
    if (new Set(group.map(g => g.to)).size > 1) for (const g of group) Object.assign(g, {status: 'invalida', message: 'Chapas do mesmo lote com valores diferentes: o campo é do lote; informe um único valor.'});
    else for (const g of group.slice(1)) Object.assign(g, {status: 'sem-mudanca', message: 'Mesmo lote: o valor é aplicado uma única vez.'});
  }
  const valid = cells.filter(c => c.status === 'valida');
  const changes = valid.map(c => {
    const row = rows[c.row], column = columns[c.col];
    return {itemId: row.item.id, field: column.field!, expected: storedValue(row.item, row.lot, column.field!) ?? null, value: (c as any).value};
  });
  // Lotes afetados: a confirmação precisa listar todos os registros do lote (chapa original e retalhos).
  const lots: Plan['lots'] = [], confirmAffected: string[] = [];
  const lotFields = new Map<string, Set<string>>();
  for (const c of valid) if (LOT_EDIT_FIELDS.includes(columns[c.col].field!)) {
    const l = rows[c.row].item.lot_id; lotFields.set(l, (lotFields.get(l) ?? new Set()).add(FIELD_NAMES[columns[c.col].field!]));
  }
  for (const [lotId, fields] of lotFields) {
    const members = items.filter(i => i.lot_id === lotId);
    const lot = rows.find(r => r.item.lot_id === lotId)?.lot;
    lots.push({lotId, nf: lot?.nf ?? '', fields: [...fields], members: members.map(m => ({id: m.id, role: m.parent_id ? 'retalho' : 'chapa original', location: m.location}))});
    if (members.length > 1) confirmAffected.push(...members.map(m => m.id));
  }
  const counts = {valida: 0, 'sem-mudanca': 0, ignorada: 0, bloqueada: 0, invalida: 0} as Record<CellStatus, number>;
  for (const c of cells) counts[c.status]++;
  const warnings = drawerWarnings(items, valid.filter(c => columns[c.col].field === 'location').map(c => ({itemId: rows[c.row].item.id, to: c.to!})));
  if (changes.length > maxChanges) warnings.unshift(`No máximo ${maxChanges} células por vez: divida a colagem.`);
  return {cells, changes, confirmAffected, lots, warnings, counts,
    canSave: changes.length > 0 && changes.length <= maxChanges && counts.bloqueada === 0 && counts.invalida === 0};
}

// Peso físico por gaveta depois das mudanças de gaveta; aviso (não bloqueio) acima de 2.000 kg.
export function drawerWarnings(items: any[], moves: {itemId: string; to: string}[]) {
  if (!moves.length) return [];
  const kg = new Map<string, number>(), moved = new Map(moves.map(m => [m.itemId, m.to]));
  for (const i of items) if (isStoredWithBalance(i)) {
    const g = drawerKey(moved.get(i.id) ?? i.location);
    kg.set(g, (kg.get(g) || 0) + unitWeight(i) * i.quantity);
  }
  const fmt = (n: number) => n.toLocaleString('pt-BR', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  return [...new Set(moves.map(m => drawerKey(m.to)))].filter(g => (kg.get(g) || 0) > DRAWER_LIMIT_KG)
    .map(g => `A gaveta ${g} ficará com ${fmt(kg.get(g)!)} kg, acima do limite de ${fmt(DRAWER_LIMIT_KG)} kg (aviso; a gravação é permitida).`);
}
