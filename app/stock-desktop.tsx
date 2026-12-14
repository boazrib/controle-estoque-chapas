'use client';

import {useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MouseEvent} from 'react';
import {createPortal} from 'react-dom';
import {ArrowDown, ArrowUp, ArrowUpRight, Check, Download, Filter, FilterX, Lock, Search, X, Maximize, Minimize} from 'lucide-react';
import {showsPlan, unitWeight} from './core';
import {LABEL_FIELDS, correctionLock, isStoredWithBalance, usageDateFor} from './edit-rules';
import {PHYSICAL_COLUMNS, SHEET_COLUMNS, cellLock, parseTsv, planChanges, sheetContext, storedValue, toTsv, type Catalogs, type Plan} from './stock-sheet';
import {AdjustQuantity, AdminCorrection, ConfirmChanges, ContextMenu, HistoryDialog, PastePreview, getJson, postOperation, type MenuEntry} from './stock-dialogs';
type StockProps = {
  items: any[];
  lots: Record<string, any>;
  reservations: any[];
  returns: any[];
  catalogs: Catalogs;
  onOpen: (item: any) => void;
  onEntry: () => void;
  onChanged: () => Promise<void> | void;
};
type Row = {item: any; lot: any; plan: string; op: string; state: string; kg: number; used: number; usage: {date: string | null; source: string | null}};
type ColumnFilter = {query: string; selected: string[]};
type FilterMap = Record<string, ColumnFilter>;
type Position = {left: number; top: number};
type Cell = {itemId: string; col: number};
type Editing = Cell & {text: string; error?: string};
type Dialog = {type: 'confirm'; plan: Plan; after: () => void} | {type: 'paste'; plan: Plan} | {type: 'adjust'; item: any}
  | {type: 'correction'; item: any; col: number} | {type: 'history'; item: any; col: number | null};

const pt = (value: number, places = 2) => Number(value || 0).toLocaleString('pt-BR', {
  minimumFractionDigits: places, maximumFractionDigits: places,
});
const justDate = (value?: string | null) => value
  ? /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}`
    : new Date(value).toLocaleDateString('pt-BR', {timeZone: 'America/Sao_Paulo'})
  : '—';
const norm = (value: unknown) => String(value ?? '').normalize('NFD')
  .replace(/[̀-ͯ]/g, '').toLocaleLowerCase('pt-BR');
const unique = (values: string[]) => [...new Set(values.filter(Boolean))]
  .sort((a, b) => a.localeCompare(b, 'pt-BR', {numeric: true}));
// Colunas "Plano de corte" e "OP": mostram reservas ativas e cortadas (showsPlan, em core.ts). Canceladas
// ficam só no histórico de eventos.
const untrustedCsv = (value: unknown) => {
  const raw = String(value ?? '');
  const safe = /^[\s]*[=+@\-\t\r]/.test(raw) ? "'" + raw : raw;
  return '"' + safe.replace(/"/g, '""') + '"';
};

function status(item: any) {
  if (item.status === 'returned') return 'Devolvida';
  if (item.status !== 'stored') return 'Fora do estoque';
  if (item.quantity === 0) return 'Consumida no corte';
  if (item.destination === 'return') return 'A devolver';
  if (item.reserved === item.quantity) return 'Reservada';
  if (item.reserved > 0) return 'Parcialmente reservada';
  return 'Disponível';
}

// A ordem abaixo acompanha a planilha da fábrica (definida em stock-sheet.ts).
const columns: [string, string][] = SHEET_COLUMNS.map(c => [c.key, c.title]);
const LAST_COL = SHEET_COLUMNS.length - 1;

// Centraliza o valor exibido e pesquisável de cada coluna.
function columnValue(row: Row, key: string): string {
  const i = row.item, l = row.lot;
  switch (key) {
    case 'arrived': return justDate(l.arrived);
    case 'client': return l.client || '—';
    case 'thickness': return pt(i.thickness);
    case 'width': return pt(i.width, 0);
    case 'height': return pt(i.height, 0);
    case 'quantity': return String(i.quantity ?? 0);
    case 'kg': return pt(row.kg);
    case 'material': return i.material || '—';
    case 'alloy': return i.alloy || '—';
    case 'characteristic': return i.characteristic || '—';
    case 'nf': return l.nf || '—';
    case 'report': return l.report || '—';
    case 'location': return i.location || '—';
    case 'usage_date': return justDate(row.usage.date);
    case 'kind': return i.kind === 'remnant' ? 'Retalho' : 'Chapa';
    case 'state': return row.state;
    case 'plan': return row.plan || '—';
    case 'op': return row.op || '—';
    case 'id': return i.id || '—';
    default: return '—';
  }
}
function sortValue(row: Row, key: string): string | number {
  const i = row.item, l = row.lot;
  if (key === 'kg') return row.kg;
  if (['thickness', 'width', 'height', 'quantity'].includes(key)) return Number(i[key] ?? 0);
  if (key === 'arrived') return l.arrived || '';
  if (key === 'usage_date') return row.usage.date || '';
  return columnValue(row, key);
}
// Texto inicial do editor (o valor guardado, no formato em que se digita).
function editText(key: string, row: Row): string {
  const field = SHEET_COLUMNS.find(c => c.key === key)?.field;
  if (!field) return '';
  const v = storedValue(row.item, row.lot, field);
  if (v === null || v === undefined) return '';
  if (key === 'arrived') return justDate(v);
  if (typeof v === 'number') return String(v).replace('.', ',');
  return String(v);
}

export default function StockDesktop({items, lots, reservations, returns, catalogs, onOpen, onChanged}: StockProps) {
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [columnFilters, setColumnFilters] = useState<FilterMap>({});
  const [includeHistory, setIncludeHistory] = useState(false);
  const [sort, setSort] = useState('arrived');
  const [descending, setDescending] = useState(true);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  const [activeFilter, setActiveFilter] = useState<string | null>(null);
  const [position, setPosition] = useState<Position>({left: 12, top: 12});
  const filterButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // Planilha: célula ativa e intervalo (sempre pelo código da chapa, nunca pela posição da linha).
  const [active, setActive] = useState<Cell | null>(null);
  // Como no Excel: a célula ativa fica no ponto de partida; Shift+setas, Shift+clique e arrastar movem só a outra ponta.
  const [extent, setExtent] = useState<Cell | null>(null);
  // Espelho síncrono da célula em edição: Esc (ou um salvamento) limpa a edição antes de o campo sair da tela, e a saída
  // do campo (blur) que o navegador dispara nesse momento não pode salvar de novo o que foi cancelado.
  const [editing, setEditingState] = useState<Editing | null>(null);
  const editingRef = useRef<Editing | null>(null);
  const setEditing = (next: Editing | null | ((e: Editing | null) => Editing | null)) => {
    const value = typeof next === 'function' ? next(editingRef.current) : next;
    editingRef.current = value; setEditingState(value);
  };
  const [saving, setSaving] = useState<string | null>(null);
  const [notice, setNotice] = useState<{kind: 'ok' | 'error' | 'info'; text: string} | null>(null);
  const [dialogState, setDialogState] = useState<Dialog | null>(null);
  // Espelho síncrono: a saída do campo (blur) acontece antes de o estado da janela chegar à tela.
  const dialogRef = useRef<Dialog | null>(null);
  const dialog = dialogState;
  const setDialog = (d: Dialog | null) => { dialogRef.current = d; setDialogState(d); };
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [menu, setMenu] = useState<{x: number; y: number} | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const committing = useRef(false);

  const plansByItem = useMemo(() => {
    const direct = new Map<string, string[]>();
    for (const reservation of reservations) {
      if (!showsPlan(reservation)) continue;
      const list = direct.get(reservation.item_id) || [];
      list.push(reservation.plan);
      direct.set(reservation.item_id, list);
    }
    const returnById = new Map(returns.map(r => [r.id, r]));
    const reserveById = new Map(reservations.map(r => [r.id, r]));
    for (const item of items) {
      if (!item.return_id) continue;
      const ret: any = returnById.get(item.return_id);
      const reservation: any = reserveById.get(ret?.reservation_id);
      if (reservation?.plan && showsPlan(reservation)) {
        const plans = direct.get(item.id) || [];
        plans.push(reservation.plan);
        direct.set(item.id, plans);
      }
    }
    return direct;
  }, [items, reservations, returns]);
  const opsByItem = useMemo(() => {
    const direct = new Map<string, string[]>();
    for (const reservation of reservations) {
      if (!showsPlan(reservation)) continue;
      const op = String(reservation.production_orders || '').trim();
      if (!op) continue;
      const list = direct.get(reservation.item_id) || [];
      list.push(op);
      direct.set(reservation.item_id, list);
    }
    const returnById = new Map(returns.map(r => [r.id, r]));
    const reserveById = new Map(reservations.map(r => [r.id, r]));
    for (const item of items) {
      if (!item.return_id) continue;
      const ret: any = returnById.get(item.return_id);
      const reservation: any = reserveById.get(ret?.reservation_id);
      if (!showsPlan(reservation)) continue;
      const op = String(reservation?.production_orders || '').trim();
      if (!op) continue;
      const list = direct.get(item.id) || [];
      list.push(op);
      direct.set(item.id, list);
    }
    return direct;
  }, [items, reservations, returns]);
  // Chapas efetivamente consumidas: soma das reservas com status 'cut' de cada item.
  // Cada reserva conta uma vez (pelo id); ativas e canceladas não entram, e o
  // retalho não herda o consumo da chapa-mãe.
  const usedByItem = useMemo(() => {
    const used = new Map<string, number>();
    const seen = new Set<string>();
    for (const reservation of reservations) {
      if (reservation.status !== 'cut' || seen.has(reservation.id)) continue;
      seen.add(reservation.id);
      used.set(reservation.item_id, (used.get(reservation.item_id) || 0) + Number(reservation.quantity || 0));
    }
    return used;
  }, [reservations]);
  const rows = useMemo<Row[]>(() => items.map(item => ({
    item,
    lot: lots[item.lot_id] || {},
    plan: unique(plansByItem.get(item.id) || []).join(', '),
    op: unique(opsByItem.get(item.id) || []).join(', '),
    state: status(item),
    kg: unitWeight(item) * item.quantity,
    used: usedByItem.get(item.id) || 0,
    // Gravada pela confirmação do corte; para cortes antigos, a data da confirmação registrada (sem gravar nada).
    usage: usageDateFor(item, reservations),
  })), [items, lots, plansByItem, opsByItem, usedByItem, reservations]);
  const ctxFor = useMemo(() => sheetContext(items, reservations, returns), [items, reservations, returns]);
  // Etiquetas com versão nova pendente de impressão e troca (sem a migração 0003 no banco: nenhuma).
  const [pendingLabels, setPendingLabels] = useState<Set<string>>(new Set());
  useEffect(() => {
    getJson('/api/inventory/labels').then(d => setPendingLabels(new Set((d.labels ?? []).map((l: any) => l.itemId))), () => setPendingLabels(new Set()));
  }, [items]);

  const generalMatch = useCallback((row: Row) => {
    if (!includeHistory && (row.item.status !== 'stored' || row.item.quantity <= 0)) return false;
    if (!search.trim()) return true;
    const i = row.item, l = row.lot;
    const productionOrders = reservations
      .filter(r => r.item_id === i.id && r.status === 'reserved')
      .map(r => r.production_orders || '')
      .join(' ');
    const all = [
      ...columns.map(([key]) => columnValue(row, key)),
      productionOrders,
      i.lot_id, i.parent_id, i.return_id, l.nf_item, l.arrived, i.usage_date,
    ].join(' ');
    return norm(all).includes(norm(search.trim()));
  }, [includeHistory, search, reservations]);

  // Filtros de colunas se combinam com E; valores marcados dentro da mesma
  // coluna se combinam com OU. Digitar filtra imediatamente, sem clicar em Aplicar.
  const matches = useCallback((row: Row, ignoreKey?: string) => {
    if (!generalMatch(row)) return false;
    return Object.entries(columnFilters).every(([key, filter]) => {
      if (key === ignoreKey) return true;
      const value = columnValue(row, key);
      if (filter.query && !norm(value).includes(norm(filter.query.trim()))) return false;
      if (filter.selected.length && !filter.selected.includes(value)) return false;
      return true;
    });
  }, [generalMatch, columnFilters]);

  const filtered = useMemo(() => rows.filter(row => matches(row)).sort((a, b) => {
    const av = sortValue(a, sort), bv = sortValue(b, sort);
    const cmp = typeof av === 'number' && typeof bv === 'number'
      ? av - bv
      : String(av).localeCompare(String(bv), 'pt-BR', {numeric: true});
    return (descending ? -cmp : cmp) || a.item.id.localeCompare(b.item.id);
  }), [rows, matches, sort, descending]);

  const activeOptions = useMemo(() => {
    if (!activeFilter) return [];
    return unique(rows.filter(row => matches(row, activeFilter))
      .map(row => columnValue(row, activeFilter)));
  }, [rows, activeFilter, matches]);
  const currentFilter = activeFilter ? columnFilters[activeFilter] || {query: '', selected: []} : null;
  const matchingOptions = activeOptions.filter(v => norm(v).includes(norm(currentFilter?.query || '')));
  const shownOptions = matchingOptions.slice(0, 80);
  const activeCount = Object.values(columnFilters).filter(f => f.query.trim() || f.selected.length).length;
  const pages = Math.max(1, Math.ceil(filtered.length / perPage));
  const pageNow = Math.min(page, pages);
  const display = filtered.slice((pageNow - 1) * perPage, pageNow * perPage);
  const storedRows = filtered.filter(row => row.item.status === 'stored' && row.item.quantity > 0);
  const totalKg = storedRows.reduce((sum, row) => sum + row.kg, 0);
  const clients = unique(filtered.map(row => row.lot.client)).length;

  // ---------- planilha: posição, intervalo e movimento (pela ordem atual de filtros e ordenação)
  const indexOf = useCallback((id?: string | null) => (id ? filtered.findIndex(r => r.item.id === id) : -1), [filtered]);
  const activeIndex = indexOf(active?.itemId);
  const extentIndex = indexOf(extent?.itemId);
  const other = extent && extentIndex >= 0 ? {r: extentIndex, c: extent.col} : null;
  const range = active && activeIndex >= 0 ? {
    r1: Math.min(activeIndex, other?.r ?? activeIndex), r2: Math.max(activeIndex, other?.r ?? activeIndex),
    c1: Math.min(active.col, other?.c ?? active.col), c2: Math.max(active.col, other?.c ?? active.col),
  } : null;
  // A chapa saiu do filtro: a seleção é limpa (nunca fica apontando para outra linha).
  useEffect(() => {
    if (active && activeIndex < 0) { setActive(null); setExtent(null); setEditing(null); }
  }, [active, activeIndex]); // eslint-disable-line react-hooks/exhaustive-deps
  const focus = extent && extentIndex >= 0 ? extent : active;
  useEffect(() => {
    if (!focus) return;
    gridRef.current?.querySelector(`[data-cell="${CSS.escape(focus.itemId)}:${focus.col}"]`)?.scrollIntoView({block: 'nearest', inline: 'nearest'});
  }, [focus?.itemId, focus?.col, pageNow]); // eslint-disable-line react-hooks/exhaustive-deps
  const focusGrid = () => gridRef.current?.focus({preventScroll: true});
  function moveTo(rowIndex: number, col: number, extend = false) {
    if (!filtered.length) return;
    const r = Math.max(0, Math.min(filtered.length - 1, rowIndex)), c = Math.max(0, Math.min(LAST_COL, col));
    const next = {itemId: filtered[r].item.id, col: c};
    if (extend && active) setExtent(next); else { setActive(next); setExtent(null); }
    setPage(Math.floor(r / perPage) + 1);
  }
  const rangeRows = () => (range ? filtered.slice(range.r1, range.r2 + 1) : []);
  const rangeMatrix = () => rangeRows().map(row => SHEET_COLUMNS.slice(range!.c1, range!.c2 + 1).map(c => {
    const v = columnValue(row, c.key); return v === '—' ? '' : v;
  }));

  // ---------- edição
  function startEdit(initial?: string) {
    if (!active || activeIndex < 0) return;
    const row = filtered[activeIndex], column = SHEET_COLUMNS[active.col];
    const lock = cellLock(row.item, column, ctxFor(row.item));
    if (lock) {
      if (column.editor === 'quantity' && isStoredWithBalance(row.item)) { setDialog({type: 'adjust', item: row.item}); return; }
      const viaCorrection = PHYSICAL_COLUMNS.includes(column.key) && column.field && !correctionLock(row.item, column.field);
      setNotice({kind: 'info', text: lock + (viaCorrection ? ' Clique com o botão direito na célula → "Correção administrativa…".' : '')});
      return;
    }
    setNotice(null);
    setEditing({...active, text: initial ?? editText(column.key, row)});
  }
  const planFor = (itemIndex: number, col: number, matrix: string[][], single: boolean) => planChanges({matrix, rowIndex: itemIndex, colIndex: col,
    rows: filtered.map(r => ({item: r.item, lot: r.lot})), columns: SHEET_COLUMNS, items, catalogs, ctxFor, single});

  async function save(plan: Plan, after: () => void, cell?: Editing) {
    if (cell) setSaving(`${cell.itemId}:${cell.col}`);
    setDialogBusy(true); setDialogError('');
    try {
      await postOperation({action: 'edit_item', changes: plan.changes, ...(plan.confirmAffected.length ? {confirmAffected: plan.confirmAffected} : {})});
      setEditing(null); setDialog(null);
      const n = plan.changes.length;
      const label = plan.changes.some(c => LABEL_FIELDS.includes(c.field))
        ? ' Dados da etiqueta mudaram: abra a ficha da chapa → Etiqueta, imprima a versão nova e substitua a etiqueta física.' : '';
      setNotice({kind: 'ok', text: (n === 1 ? 'Alteração salva e registrada no histórico.' : `${n} alterações salvas numa única gravação e registradas no histórico.`) + label});
      await onChanged();
      after();
    } catch (e: any) {
      if (dialog || !cell) setDialogError(e.message);
      if (cell) setEditing({...cell, error: e.message});
    } finally { setSaving(null); setDialogBusy(false); }
  }
  async function commit(dr: number, dc: number) {
    const ed = editingRef.current;
    if (!ed || committing.current) return;
    committing.current = true;
    try {
      const index = indexOf(ed.itemId);
      if (index < 0) { setEditing(null); return; }
      const plan = planFor(index, ed.col, [[ed.text]], true), cell = plan.cells[0];
      const after = () => { focusGrid(); if (dr || dc) moveTo(index + dr, ed.col + dc); };
      if (cell.status === 'sem-mudanca') { setEditing(null); after(); return; }
      if (cell.status !== 'valida') { setEditing({...ed, error: cell.message}); return; }
      if (plan.confirmAffected.length || plan.warnings.length) { setDialogError(''); setDialog({type: 'confirm', plan, after}); return; }
      await save(plan, after, ed);
    } finally { committing.current = false; }
  }
  function cancelEdit() { setEditing(null); focusGrid(); }

  // ---------- teclado (só com o foco na planilha; filtros, busca e janelas têm os próprios controles)
  // Uma célula em edição (por exemplo, com valor inválido) não pode deixar a planilha "presa" em silêncio: o foco volta
  // para ela, com o aviso de como sair. O que foi digitado continua lá.
  function backToEditor() {
    const ed = editingRef.current;
    if (!ed) return false;
    gridRef.current?.querySelector<HTMLElement>('.sheet-editor')?.focus();
    setNotice({kind: 'info', text: `Corrija o valor da célula em edição (${SHEET_COLUMNS[ed.col].title}) e pressione Enter, ou pressione Esc para cancelar.`});
    return true;
  }
  function onGridKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.target === gridRef.current && editingRef.current) { e.preventDefault(); backToEditor(); return; }
    if (editing || dialog || menu || e.target !== gridRef.current) return;
    const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', 'F2'];
    if (!active || activeIndex < 0) {
      if (keys.includes(e.key) && display.length) { e.preventDefault(); moveTo((pageNow - 1) * perPage, 0); }
      return;
    }
    // Com Shift, as setas movem a outra ponta da seleção; sem Shift, a célula ativa.
    const ext = e.shiftKey, ctrl = e.ctrlKey || e.metaKey, base = ext && other ? other : {r: activeIndex, c: active.col};
    const r = base.r, c = base.c;
    const go = (row: number, col: number, extend = false) => { e.preventDefault(); moveTo(row, col, extend); };
    switch (e.key) {
      case 'ArrowUp': return go(ctrl ? 0 : r - 1, c, ext);
      case 'ArrowDown': return go(ctrl ? filtered.length - 1 : r + 1, c, ext);
      case 'ArrowLeft': return go(r, ctrl ? 0 : c - 1, ext);
      case 'ArrowRight': return go(r, ctrl ? LAST_COL : c + 1, ext);
      case 'Home': return go(ctrl ? 0 : r, 0, ext);
      case 'End': return go(ctrl ? filtered.length - 1 : r, LAST_COL, ext);
      case 'PageUp': return go(r - perPage, c, ext);
      case 'PageDown': return go(r + perPage, c, ext);
      // Tab avança; na última coluna (ou Shift+Tab na primeira) sai da planilha, para o teclado não ficar preso.
      case 'Tab': if (ext ? active.col > 0 : active.col < LAST_COL) go(activeIndex, active.col + (ext ? -1 : 1)); return;
      case 'Enter': case 'F2': e.preventDefault(); return startEdit();
      case 'Escape': setExtent(null); setNotice(null); return;
      case 'ContextMenu': { e.preventDefault(); return openMenuAtCell(); }
    }
    if (e.key === 'F10' && e.shiftKey) { e.preventDefault(); return openMenuAtCell(); }
    // Começar a digitar substitui o conteúdo (como no Excel) nas colunas de texto, número, data e gaveta.
    const editor = SHEET_COLUMNS[c].editor;
    if (e.key.length === 1 && !ctrl && !e.altKey && ['text', 'number', 'date', 'drawer'].includes(String(editor))) { e.preventDefault(); startEdit(e.key); }
  }
  function onEditorKey(e: KeyboardEvent<HTMLInputElement | HTMLSelectElement>) {
    if (e.key === 'Enter') { e.preventDefault(); void commit(1, 0); }
    else if (e.key === 'Tab') { e.preventDefault(); void commit(0, e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
  }
  function onCopy(e: ClipboardEvent<HTMLDivElement>) {
    if (editing || !range || e.target !== gridRef.current) return;
    e.preventDefault();
    const m = rangeMatrix();
    e.clipboardData.setData('text/plain', toTsv(m));
    setNotice({kind: 'info', text: `${m.length * (m[0]?.length ?? 0)} célula(s) copiada(s).`});
  }
  function onPaste(e: ClipboardEvent<HTMLDivElement>) {
    if (editing || !active || !range || e.target !== gridRef.current) return;
    const matrix = parseTsv(e.clipboardData.getData('text/plain'));
    if (!matrix.length) return;
    e.preventDefault();
    setDialogError('');
    // Como no Excel: a colagem começa no canto superior esquerdo da seleção.
    setDialog({type: 'paste', plan: planFor(range.r1, range.c1, matrix, false)});
  }

  // ---------- mouse e menu do botão direito
  function onCellMouseDown(e: MouseEvent, itemId: string, col: number) {
    // Uma célula em edição é salva pela saída do campo (blur), que acontece logo depois deste clique. Se ela já está
    // com erro, o clique não muda a seleção: o foco volta para a célula em edição.
    if (e.button !== 0) return;
    if (editingRef.current?.error) { e.preventDefault(); backToEditor(); return; }
    const i = indexOf(itemId);
    if (e.shiftKey && active) moveTo(i, col, true); else moveTo(i, col);
  }
  function onCellEnter(e: MouseEvent, itemId: string, col: number) {
    if (e.buttons === 1 && active && !editing) moveTo(indexOf(itemId), col, true);
  }
  function onCellMenu(e: MouseEvent, itemId: string, col: number) {
    e.preventDefault();
    const i = indexOf(itemId);
    const inside = range && i >= range.r1 && i <= range.r2 && col >= range.c1 && col <= range.c2;
    if (!inside) moveTo(i, col);
    setMenu({x: e.clientX, y: e.clientY});
  }
  function openMenuAtCell() {
    if (!active) return;
    const el = gridRef.current?.querySelector(`[data-cell="${CSS.escape(active.itemId)}:${active.col}"]`);
    const r = el?.getBoundingClientRect();
    setMenu({x: r ? r.left + 12 : 40, y: r ? r.bottom - 4 : 40});
  }
  function menuEntries(): MenuEntry[] {
    if (!active || activeIndex < 0) return [];
    const row = filtered[activeIndex], column = SHEET_COLUMNS[active.col], lock = cellLock(row.item, column, ctxFor(row.item));
    const entries: MenuEntry[] = [
      {label: 'Histórico de edições desta célula', onClick: () => setDialog({type: 'history', item: row.item, col: active.col})},
      {label: 'Histórico completo da chapa', onClick: () => setDialog({type: 'history', item: row.item, col: null})},
      {label: '', onClick: () => {}, separator: true},
      {label: 'Editar célula (Enter)', onClick: () => startEdit(), disabled: !!lock, hint: lock ?? undefined},
    ];
    if (column.editor === 'quantity') entries.push({label: 'Ajustar quantidade…', onClick: () => setDialog({type: 'adjust', item: row.item}),
      disabled: !isStoredWithBalance(row.item), hint: isStoredWithBalance(row.item) ? undefined : 'Material consumido ou devolvido.'});
    if (PHYSICAL_COLUMNS.includes(column.key)) {
      const cl = correctionLock(row.item, column.field!);
      entries.push({label: 'Correção administrativa…', onClick: () => setDialog({type: 'correction', item: row.item, col: active.col}), disabled: !!cl, hint: cl ?? undefined});
    }
    entries.push({label: '', onClick: () => {}, separator: true},
      {label: range && (range.r2 > range.r1 || range.c2 > range.c1) ? 'Copiar seleção' : 'Copiar', onClick: () => {
        const text = toTsv(rangeMatrix());
        navigator.clipboard?.writeText(text).then(() => setNotice({kind: 'info', text: 'Copiado.'}), () => setNotice({kind: 'error', text: 'O navegador não permitiu copiar: use Ctrl+C.'}));
      }},
      {label: 'Abrir ficha do material', onClick: () => onOpen(row.item)});
    return entries;
  }
  const closeDialog = () => { if (!dialogBusy) { setDialog(null); setDialogError(''); focusGrid(); } };
  const doneDialog = async (msg: string) => {
    const label = dialog?.type === 'correction' ? ' Dados da etiqueta mudaram: imprima a versão nova e substitua a etiqueta física dos registros corrigidos.' : '';
    setDialog(null); setNotice({kind: 'ok', text: msg + label}); await onChanged(); focusGrid();
  };

  const updateFilter = (key: string, patch: Partial<ColumnFilter>) => {
    setColumnFilters(previous => {
      const old = previous[key] || {query: '', selected: []};
      return {...previous, [key]: {...old, ...patch}};
    });
    setPage(1);
  };
  const clearColumn = (key: string) => {
    setColumnFilters(previous => {
      const next = {...previous};
      delete next[key];
      return next;
    });
    setPage(1);
  };
  const clearAll = () => {
    setSearch('');
    setColumnFilters({});
    setPage(1);
  };
  const sortBy = (key: string, direction?: 'asc' | 'desc') => {
    if (direction) setDescending(direction === 'desc');
    else if (sort === key) setDescending(!descending);
    else setDescending(key === 'arrived' || key === 'kg');
    setSort(key);
    setPage(1);
  };

  useEffect(() => {
    if (!activeFilter) return;
    const updatePosition = () => {
      const button = filterButtons.current[activeFilter];
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const width = 302;
      setPosition({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        top: Math.max(8, Math.min(rect.bottom + 7, window.innerHeight - 360)),
      });
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (filterButtons.current[activeFilter]?.contains(target)) return;
      setActiveFilter(null);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setActiveFilter(null);
    };
    updatePosition();
    searchInputRef.current?.focus();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [activeFilter]);

  function exportCsv() {
    const headings = [...columns.map(c => c[1]), 'Item NF', 'Lote origem', 'ID completo',
      'ID chapa-mãe', 'Reservado', 'Qtd física', 'Peso unitário kg', 'Destino', 'Qtd. utilizada'];
    const out = filtered.map(({item: i, lot: l, plan: p, op: o, state: s, kg, used: u, usage}) => [
      l.arrived, l.client, i.thickness, i.width, i.height, i.quantity, pt(kg),
      i.material, i.alloy, i.characteristic || '', l.nf, l.report, i.location,
      usage.date || '', i.kind === 'remnant' ? 'Retalho' : 'Chapa', s, p, o, i.id,
      l.nf_item, i.lot_id, i.id, i.parent_id || '', i.reserved, i.quantity,
      pt(unitWeight(i)), i.destination, u,
    ]);
    const csv = '﻿' + [headings, ...out]
      .map(row => row.map(untrustedCsv).join(';')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], {type: 'text/csv;charset=utf-8'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'estoque-rastreavel-estoque-chapas.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // Conteúdo de cada célula (o mesmo de antes da planilha editável).
  function content(row: Row, key: string) {
    const {item: i, lot: l, plan: p, op: o, state: s, kg, used: u, usage} = row;
    switch (key) {
      case 'arrived': return justDate(l.arrived);
      case 'client': return <>{l.client || '—'}<small>{l.owner === 'company' ? 'Empresa' : 'Cliente'}</small></>;
      case 'thickness': return pt(i.thickness);
      case 'width': return pt(i.width, 0);
      case 'height': return pt(i.height, 0);
      case 'quantity': return <>{i.quantity}<small>{[i.reserved ? `${i.reserved} reservadas` : '',
        u ? `${u} ${u === 1 ? 'utilizada' : 'utilizadas'} no corte` : ''].filter(Boolean).join(' · ')}</small></>;
      case 'kg': return <>{pt(kg)}<small>{pt(unitWeight(i))} kg/un.</small></>;
      case 'material': return i.material;
      case 'alloy': return i.alloy;
      case 'characteristic': return i.characteristic || '—';
      case 'nf': return <>{l.nf || '—'}<small>Item {l.nf_item || '—'}</small></>;
      case 'report': return l.report || '—';
      case 'location': return i.location || '—';
      case 'usage_date': return usage.date
        ? <span title={usage.source === 'registrada' ? 'Gravada na confirmação do corte' : 'Data da confirmação do corte registrada (cortes anteriores à gravação automática)'}>
          {justDate(usage.date)}{usage.source !== 'registrada' && <small>pelo registro do corte</small>}</span>
        : '—';
      case 'kind': return <span className={`stock-tag ${i.kind === 'remnant' ? 'stock-remnant' : ''}`}>{i.kind === 'remnant' ? 'Retalho' : 'Chapa'}</span>;
      case 'state': return <span className={`stock-state ${s === 'Disponível' ? 'stock-state-good'
        : s === 'Reservada' || s === 'Parcialmente reservada' ? 'stock-state-warn' : ''}`}>{s}</span>;
      case 'plan': return p || '—';
      case 'op': return o || '—';
      case 'id': return <>{i.id.slice(0, 10)}…<small>{i.parent_id ? 'Reentrada vinculada' : 'Entrada original'}</small>
        {pendingLabels.has(i.id) && <small className="sheet-label-badge" title="Dados da etiqueta mudaram: imprima a versão nova e substitua a etiqueta física">Etiqueta: nova versão pendente</small>}</>;
    }
    return '—';
  }
  const CELL_CLASS: Record<string, string> = {client: 'stock-strong', thickness: 'stock-number', width: 'stock-number', height: 'stock-number',
    quantity: 'stock-number', kg: 'stock-number stock-strong', nf: 'stock-mono', location: 'stock-strong', id: 'stock-mono'};
  function editor(row: Row, col: number) {
    const column = SHEET_COLUMNS[col], value = editing!.text;
    const set = (text: string) => setEditing(ed => (ed ? {...ed, text, error: undefined} : ed));
    const common = {autoFocus: true, className: 'sheet-editor', 'aria-label': `Editar ${column.title}`,
      onKeyDown: (e: KeyboardEvent<any>) => onEditorKey(e),
      onBlur: () => { if (!dialogRef.current && editingRef.current) void commit(0, 0); }, onMouseDown: (e: MouseEvent<any>) => e.stopPropagation()};
    const activeList = (l: any[]) => l.filter(x => Number(x.active) === 1 || x.active === true);
    const options = (list: string[]) => [...new Set([value, ...list].filter(Boolean))];
    if (column.editor === 'client') return <select {...common} value={value} onChange={e => set(e.target.value)}>
      {options(activeList(catalogs.clients).map(c => c.name)).map(n => <option key={n} value={n}>{n}</option>)}</select>;
    if (column.editor === 'material') return <select {...common} value={value} onChange={e => set(e.target.value)}>
      {options(activeList(catalogs.materials).map(m => m.name)).map(n => <option key={n} value={n}>{n}</option>)}</select>;
    if (column.editor === 'alloy') {
      const mid = catalogs.materials.find(m => m.name === row.item.material)?.id;
      return <select {...common} value={value} onChange={e => set(e.target.value)}>
        {options(activeList(catalogs.alloys).filter(a => a.material_id === mid).map(a => a.name)).map(n => <option key={n} value={n}>{n}</option>)}</select>;
    }
    if (column.editor === 'thickness') return <select {...common} value={value} onChange={e => set(e.target.value)}>
      {options(activeList(catalogs.thicknesses).map(t => String(t.value).replace('.', ','))).map(n => <option key={n} value={n}>{n}</option>)}</select>;
    return <input {...common} value={value} placeholder={column.editor === 'date' ? 'DD/MM/AAAA' : column.editor === 'drawer' ? 'A-01' : ''}
      inputMode={column.editor === 'number' ? 'decimal' : undefined} onChange={e => set(e.target.value)}/>;
  }

  const activeRow = active && activeIndex >= 0 ? filtered[activeIndex] : null;
  const activeColumn = active ? SHEET_COLUMNS[active.col] : null;
  const activeLock = activeRow && activeColumn ? cellLock(activeRow.item, activeColumn, ctxFor(activeRow.item)) : null;
  const rangeSize = range ? (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1) : 0;

  return <section className={`panel stock-panel ${expanded ? 'stock-panel-expanded' : ''}`}>
    <div className="panel-head stock-panel-heading">
      <div><h2>Estoque rastreável de chapas e retalhos</h2>
        <p>Planilha na ordem da fábrica: setas para navegar, Enter, F2 ou duplo clique para editar, Ctrl+C e Ctrl+V para copiar e colar,
          botão direito para o histórico. Use o ícone de filtro em cada coluna.</p></div>
      <button
        type="button"
        className="secondary"
        onClick={() => {
          setExpanded(!expanded);
          setActiveFilter(null);
        }}
        aria-label={expanded ? 'Voltar ao normal' : 'Expandir tabela'}
        title={expanded ? 'Voltar ao normal' : 'Expandir tabela'}
      >
        {expanded ? <Minimize size={16}/> : <Maximize size={16}/>}
        {expanded ? 'Voltar ao normal' : 'Expandir tabela'}
      </button>
      <button type="button" className="secondary" onClick={exportCsv}>
        <Download size={16}/> Exportar resultado ({filtered.length})
      </button>
    </div>

    <div className="stock-searchbar stock-searchbar-compact">
      <div className="search stock-main-search"><Search size={16}/>
        <input aria-label="Busca geral de estoque" placeholder="Busca geral (NF, cliente, plano, código...)"
          value={search} onChange={e => {setSearch(e.target.value); setPage(1);}}/>
      </div>
      <label className="stock-include-history"><input type="checkbox" checked={includeHistory}
        onChange={e => {setIncludeHistory(e.target.checked); setPage(1);}}/>
        Incluir consumidas/devolvidas
      </label>
      {(activeCount > 0 || search) && <button type="button" className="stock-clear-compact"
        onClick={clearAll}><FilterX size={15}/> Limpar filtros ({activeCount})</button>}
    </div>

    <div className="stock-result-bar">
      <div><strong>{filtered.length.toLocaleString('pt-BR')}</strong> registros encontrados
        <span>·</span> <strong>{pt(totalKg)}</strong> kg físicos
        <span>·</span> <strong>{clients}</strong> clientes
        <span>·</span> {storedRows.length} registros ativos</div>
      <small>{activeCount ? `${activeCount} coluna(s) filtrada(s) · ` : ''}
        Clique no <Filter size={11} style={{display: 'inline', verticalAlign: 'middle'}}/> de uma coluna para digitar ou selecionar valores.
      </small>
    </div>

    {notice && <div className={`sheet-notice sheet-notice-${notice.kind}`} role="status" aria-live="polite">
      {notice.kind === 'ok' ? <Check size={15}/> : notice.kind === 'error' ? <X size={15}/> : <Lock size={14}/>}
      <span>{notice.text}</span><button type="button" aria-label="Fechar aviso" onClick={() => setNotice(null)}><X size={14}/></button></div>}

    <div className="stock-table-scroll sheet-scroll" role="region" ref={gridRef}
      aria-label="Planilha do estoque: setas para navegar, Enter para editar, botão direito para o histórico" tabIndex={0}
      onKeyDown={onGridKey} onCopy={onCopy} onPaste={onPaste}>
      <table className="stock-grid sheet-grid" role="grid" aria-rowcount={filtered.length + 1} aria-colcount={columns.length}><thead><tr>
        {columns.map(([key, title], ci) => {
          const applied = columnFilters[key];
          const isActive = Boolean(applied?.query.trim() || applied?.selected.length);
          return <th key={key} scope="col" className={range && ci >= range.c1 && ci <= range.c2 ? 'sheet-col-active' : undefined}
            aria-sort={sort === key ? (descending ? 'descending' : 'ascending') : undefined}>
            <div className="stock-column-heading">
              <button type="button" className="stock-sort-button" onClick={() => sortBy(key)}
                aria-label={`Ordenar por ${title}`} title={`Ordenar por ${title}`}>
                <span>{title}</span>{sort === key ? (descending ? <ArrowDown size={12}/> : <ArrowUp size={12}/>) : null}
              </button>
              <button type="button" className={`stock-filter-trigger ${isActive ? 'stock-filter-applied' : ''}`}
                ref={el => {filterButtons.current[key] = el;}}
                onClick={() => setActiveFilter(previous => previous === key ? null : key)}
                aria-label={`Filtrar coluna ${title}`}
                aria-expanded={activeFilter === key}
                aria-haspopup="dialog"
                title={isActive ? `Filtro ativo em ${title}` : `Filtrar ${title}`}>
                <Filter size={13}/>{isActive && <span className="stock-filter-indicator"/>}
              </button>
            </div>
          </th>;
        })}
        <th scope="col" className="stock-actions-col">Ficha</th>
      </tr></thead><tbody>
        {display.map(row => {
          const i = row.item, index = indexOf(i.id), ctx = ctxFor(i);
          return <tr key={i.id} aria-rowindex={index + 2} className={activeIndex === index ? 'sheet-row-active' : undefined}>
            {SHEET_COLUMNS.map((column, ci) => {
              const isActive = !!active && active.itemId === i.id && active.col === ci;
              const inRange = range && index >= range.r1 && index <= range.r2 && ci >= range.c1 && ci <= range.c2;
              const isEditing = !!editing && editing.itemId === i.id && editing.col === ci;
              const lock = cellLock(i, column, ctx);
              const key = `${i.id}:${ci}`;
              const cls = [CELL_CLASS[column.key] ?? '', 'sheet-cell', isActive ? 'sheet-active' : '', inRange && !isActive ? 'sheet-range' : '',
                lock ? 'sheet-locked' : 'sheet-editable', saving === key ? 'sheet-saving' : '', isEditing && editing?.error ? 'sheet-cell-error' : ''].filter(Boolean).join(' ');
              return <td key={column.key} role="gridcell" data-cell={key} className={cls} aria-selected={isActive || !!inRange}
                aria-readonly={!!lock} title={isEditing ? undefined : lock ?? `${column.title}: Enter, F2 ou duplo clique para editar`}
                onMouseDown={e => onCellMouseDown(e, i.id, ci)} onMouseEnter={e => onCellEnter(e, i.id, ci)}
                onDoubleClick={() => startEdit()} onContextMenu={e => onCellMenu(e, i.id, ci)}>
                {isEditing ? <>{editor(row, ci)}{editing?.error && <span className="sheet-cell-message" role="alert">{editing.error}</span>}</> : content(row, column.key)}
                {isActive && lock && !isEditing && <Lock className="sheet-lock-icon" size={11} aria-hidden="true"/>}
              </td>;
            })}
            <td className="stock-actions-col">
              <button
                type="button"
                className="stock-open"
                onClick={() => onOpen(i)}
                aria-label={`Abrir ficha do material ${i.id}`}
                title="Abrir ficha do material"
              >
                <ArrowUpRight size={16}/>
              </button>
            </td>
          </tr>;
        })}
      </tbody></table>
      {!filtered.length && <div className="stock-no-results"><strong>Nenhuma chapa encontrada</strong>
        <p>Altere a busca ou limpe os filtros das colunas.</p>
        <button type="button" className="secondary" onClick={clearAll}>Limpar filtros</button></div>}
    </div>

    <div className="sheet-status" aria-live="polite">
      {activeRow && activeColumn ? <>
        <span>Linha <b>{activeIndex + 1}</b> de {filtered.length} · <b>{activeColumn.title}</b> · chapa <span className="stock-mono">{activeRow.item.id.slice(0, 10)}…</span></span>
        {rangeSize > 1 && <span>{rangeSize} células selecionadas · Ctrl+C copia</span>}
        <span className={activeLock ? 'sheet-status-lock' : 'sheet-status-ok'}>{activeLock
          ? <><Lock size={12}/> {activeLock}</>
          : 'Editável: Enter, F2, duplo clique ou comece a digitar · Esc cancela · Ctrl+V cola com prévia'}</span>
      </> : <span>Clique numa célula ou use Tab até a planilha para navegar com as setas. Botão direito: histórico da célula e da chapa.</span>}
    </div>

    <div className="stock-pagination">
      <span>Mostrando {filtered.length ? (pageNow - 1) * perPage + 1 : 0}–{Math.min(pageNow * perPage, filtered.length)} de {filtered.length}</span>
      <label>Linhas por página <select value={perPage}
        onChange={e => {setPerPage(Number(e.target.value)); setPage(1);}}>
        <option value={25}>25</option><option value={50}>50</option><option value={100}>100</option>
      </select></label>
      <div className="stock-pages"><button type="button" className="secondary"
        disabled={pageNow === 1} onClick={() => setPage(pageNow - 1)}>Anterior</button>
        <span>{pageNow} / {pages}</span>
        <button type="button" className="secondary" disabled={pageNow === pages}
          onClick={() => setPage(pageNow + 1)}>Próxima</button></div>
    </div>

    {menu && <ContextMenu x={menu.x} y={menu.y} entries={menuEntries()} onClose={() => { setMenu(null); focusGrid(); }}/>}
    {dialog?.type === 'confirm' && <ConfirmChanges plan={dialog.plan} busy={dialogBusy} error={dialogError}
      onConfirm={() => { const ed = editing ?? undefined; void save(dialog.plan, dialog.after, ed); }} onCancel={closeDialog}/>}
    {dialog?.type === 'paste' && <PastePreview plan={dialog.plan} busy={dialogBusy} error={dialogError}
      onSave={() => void save(dialog.plan, focusGrid)} onCancel={closeDialog}/>}
    {dialog?.type === 'adjust' && <AdjustQuantity item={dialog.item} onDone={doneDialog} onCancel={closeDialog}/>}
    {dialog?.type === 'correction' && <AdminCorrection item={dialog.item} column={SHEET_COLUMNS[dialog.col]} catalogs={catalogs} onDone={doneDialog} onCancel={closeDialog}/>}
    {dialog?.type === 'history' && <HistoryDialog item={dialog.item} column={dialog.col === null ? null : SHEET_COLUMNS[dialog.col]} onClose={closeDialog}/>}

    {activeFilter && currentFilter && typeof document !== 'undefined' && createPortal(
      <div className="stock-filter-popover" ref={menuRef} role="dialog"
        aria-label={`Filtro da coluna ${columns.find(([key]) => key === activeFilter)?.[1]}`}
        style={{left: position.left, top: position.top}}>
        <div className="stock-filter-popover-title">
          <strong><Filter size={15}/>{columns.find(([key]) => key === activeFilter)?.[1]}</strong>
          <button type="button" className="stock-filter-close" aria-label="Fechar filtro"
            onClick={() => setActiveFilter(null)}><X size={17}/></button>
        </div>
        <div className="stock-filter-search"><Search size={16}/>
          <input ref={searchInputRef} aria-label="Digite para filtrar esta coluna"
            placeholder="Digite para filtrar..." value={currentFilter.query}
            onChange={e => updateFilter(activeFilter, {query: e.target.value})}/>
          {currentFilter.query && <button type="button" aria-label="Apagar texto"
            onClick={() => updateFilter(activeFilter, {query: ''})}><X size={15}/></button>}
        </div>
        <p className="stock-filter-hint">A tabela é filtrada enquanto você digita.</p>
        <div className="stock-filter-order">
          <button type="button" onClick={() => sortBy(activeFilter, 'asc')}><ArrowUp size={14}/> Crescente</button>
          <button type="button" onClick={() => sortBy(activeFilter, 'desc')}><ArrowDown size={14}/> Decrescente</button>
        </div>
        <div className="stock-filter-values-header">
          <strong>Selecionar valores</strong>
          <button type="button" onClick={() => updateFilter(activeFilter, {
            selected: unique([...currentFilter.selected, ...shownOptions]),
          })}>Marcar visíveis</button>
        </div>
        <div className="stock-filter-values">
          {shownOptions.map(value => <label key={value} className="stock-filter-option">
            <input type="checkbox" checked={currentFilter.selected.includes(value)}
              onChange={e => updateFilter(activeFilter, {
                selected: e.target.checked
                  ? [...currentFilter.selected, value]
                  : currentFilter.selected.filter(v => v !== value),
              })}/>
            <span title={value}>{value}</span>
            {currentFilter.selected.includes(value) && <Check size={13}/>}
          </label>)}
          {!shownOptions.length && <p className="stock-filter-empty">Nenhum valor corresponde à pesquisa.</p>}
        </div>
        {matchingOptions.length > 80 && <small className="stock-filter-more">
          Exibindo 80 de {matchingOptions.length} valores. Digite para refinar.
        </small>}
        <div className="stock-filter-footer">
          <button type="button" className="stock-filter-clear" onClick={() => clearColumn(activeFilter)}>
            <FilterX size={14}/> Limpar esta coluna</button>
          <button type="button" className="stock-filter-done" onClick={() => setActiveFilter(null)}>Concluir</button>
        </div>
      </div>, document.body,
    )}
  </section>;
}
