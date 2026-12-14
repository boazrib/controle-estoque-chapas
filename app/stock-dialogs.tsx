'use client';
// Diálogos da planilha do estoque: confirmação (lote e peso), prévia da colagem, ajuste de inventário, correção
// administrativa, históricos (somente leitura) e o menu do botão direito. Toda regra é conferida de novo no servidor.
import {useEffect, useRef, useState, type KeyboardEvent, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {AlertCircle, X} from 'lucide-react';
import {FIELD_NAMES, REASON_MIN} from './edit-rules';
import {SHEET_COLUMNS, type Catalogs, type Plan, type SheetColumn} from './stock-sheet';

export async function postOperation(body: Record<string, any>) {
  const r = await fetch('/api/inventory', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({...body, operationId: body.operationId ?? crypto.randomUUID()})});
  const v: any = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(v.error || 'Não foi possível salvar. Nada foi gravado.');
  return v;
}
export async function getJson(url: string) {
  const r = await fetch(url, {cache: 'no-store'});
  const v: any = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(v.error || 'Não foi possível consultar.');
  return v;
}
const when = (iso: string) => (iso ? new Date(iso).toLocaleString('pt-BR', {dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo'}) : '—');
const shortId = (id: string) => String(id ?? '').slice(0, 10) + '…';
const columnTitle = (key: string) => SHEET_COLUMNS.find(c => c.key === key)?.title ?? key;
const KIND: Record<string, string> = {edicao: 'Edição na planilha', ajuste_quantidade: 'Ajuste de inventário', correcao_administrativa: 'Correção administrativa'};
const fmtNumber = (v: any) => (v === null || v === undefined || v === '' ? '—' : Number(v).toLocaleString('pt-BR'));

function Modal({title, onClose, children, footer, wide = false}: {title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean}) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => { ref.current?.querySelector<HTMLElement>('input,select,textarea,button.primary,button')?.focus(); }, []);
  return createPortal(<div className="overlay sheet-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section ref={ref} className={'modal sheet-modal' + (wide ? ' wide' : '')} role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <div className="modal-head"><h2>{title}</h2><button type="button" className="icon" onClick={onClose} aria-label="Fechar"><X size={18}/></button></div>
      <div className="sheet-modal-body">{children}</div>
      {footer && <div className="modal-footer">{footer}</div>}
    </section></div>, document.body);
}
const ErrorBox = ({text}: {text: string}) => (text ? <div className="alert danger sheet-error" role="alert"><AlertCircle size={17}/>{text}</div> : null);

// Lista dos registros do lote afetados por uma correção de Data, Cliente, Nota ou Nº relatório.
function LotList({plan}: {plan: Plan}) {
  return <>{plan.lots.filter(l => l.members.length > 1).map(l => <div key={l.lotId} className="sheet-lot">
    <p><strong>{l.fields.join(', ')}</strong> {l.fields.length > 1 ? 'são campos' : 'é campo'} do lote (NF {l.nf || '—'}): a correção vale para os {l.members.length} registros abaixo.</p>
    <table className="sheet-mini"><thead><tr><th>Código</th><th>Registro</th><th>Gaveta</th></tr></thead>
      <tbody>{l.members.map(m => <tr key={m.id}><td className="stock-mono" title={m.id}>{shortId(m.id)}</td><td>{m.role}</td><td>{m.location}</td></tr>)}</tbody></table>
  </div>)}</>;
}
const needsLotConfirmation = (plan: Plan) => plan.lots.some(l => l.members.length > 1);

// Confirmação antes de salvar uma célula que afeta o lote inteiro ou leva a gaveta acima de 2.000 kg.
export function ConfirmChanges({plan, busy, error, onConfirm, onCancel}: {plan: Plan; busy: boolean; error: string; onConfirm: () => void; onCancel: () => void}) {
  const lot = needsLotConfirmation(plan), [checked, setChecked] = useState(!lot);
  return <Modal title={lot ? 'Confirmar correção do lote' : 'Confirmar alteração'} onClose={() => !busy && onCancel()} footer={<>
    <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancelar</button>
    <button type="button" className="primary" disabled={busy || !checked} onClick={onConfirm}>{busy ? 'Salvando…' : 'Confirmar e salvar'}</button></>}>
    <ul className="sheet-changes">{plan.cells.filter(c => c.status === 'valida').map(c => <li key={c.row + ':' + c.col}>
      <strong>{columnTitle(c.column)}</strong>: {c.from} → <b>{c.to}</b></li>)}</ul>
    <LotList plan={plan}/>
    {plan.warnings.map(w => <p key={w} className="sheet-warning"><AlertCircle size={15}/>{w}</p>)}
    {lot && <label className="sheet-check"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
      Confirmo que a alteração vale para a chapa original e todos os retalhos listados.</label>}
    <ErrorBox text={error}/>
  </Modal>;
}

// Prévia da colagem: cada célula classificada; só salva sem bloqueios nem erros, tudo numa única gravação.
export function PastePreview({plan, busy, error, onSave, onCancel}: {plan: Plan; busy: boolean; error: string; onSave: () => void; onCancel: () => void}) {
  const lot = needsLotConfirmation(plan), [checked, setChecked] = useState(!lot);
  const problems = plan.cells.filter(c => c.status === 'bloqueada' || c.status === 'invalida');
  const ignored = plan.cells.filter(c => c.status === 'ignorada' || c.status === 'sem-mudanca');
  const valid = plan.cells.filter(c => c.status === 'valida');
  const label: Record<string, string> = {valida: 'Válidas', 'sem-mudanca': 'Sem mudança', ignorada: 'Ignoradas', bloqueada: 'Bloqueadas', invalida: 'Inválidas'};
  return <Modal wide title="Prévia da colagem" onClose={() => !busy && onCancel()} footer={<>
    <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancelar</button>
    <button type="button" className="primary" disabled={busy || !plan.canSave || !checked} onClick={onSave}>
      {busy ? 'Salvando…' : `Salvar ${plan.changes.length} alteração(ões)`}</button></>}>
    <div className="sheet-counts">{Object.entries(plan.counts).map(([k, n]) => <span key={k} className={'sheet-count sheet-count-' + k}>{label[k]}: <b>{n}</b></span>)}</div>
    {!plan.canSave && <p className="sheet-warning"><AlertCircle size={15}/>{problems.length ? 'Há células bloqueadas ou inválidas: corrija a origem ou cole só as células permitidas. Nada será gravado.' : 'Nenhuma alteração para salvar.'}</p>}
    {problems.length > 0 && <><h3 className="sheet-subtitle">Bloqueadas e inválidas</h3><table className="sheet-mini"><thead><tr><th>Linha</th><th>Coluna</th><th>Valor colado</th><th>Motivo</th></tr></thead>
      <tbody>{problems.map(c => <tr key={c.row + ':' + c.col} className={'sheet-row-' + c.status}><td>{c.row + 1}</td><td>{columnTitle(c.column)}</td><td>{c.text || '—'}</td><td>{c.message}</td></tr>)}</tbody></table></>}
    {valid.length > 0 && <><h3 className="sheet-subtitle">Alterações</h3><table className="sheet-mini"><thead><tr><th>Código</th><th>Coluna</th><th>Atual</th><th>Novo</th></tr></thead>
      <tbody>{valid.map(c => <tr key={c.row + ':' + c.col}><td className="stock-mono" title={c.itemId ?? ''}>{shortId(c.itemId ?? '')}</td><td>{columnTitle(c.column)}</td><td>{c.from}</td><td><b>{c.to}</b></td></tr>)}</tbody></table></>}
    <LotList plan={plan}/>
    {plan.warnings.map(w => <p key={w} className="sheet-warning"><AlertCircle size={15}/>{w}</p>)}
    {ignored.length > 0 && <details className="sheet-details"><summary>{ignored.length} célula(s) ignorada(s) ou sem mudança</summary>
      <ul>{ignored.slice(0, 200).map(c => <li key={c.row + ':' + c.col}>Linha {c.row + 1} · {columnTitle(c.column) || '—'}: {c.message}</li>)}</ul></details>}
    {lot && <label className="sheet-check"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
      Confirmo que as correções de lote valem para a chapa original e todos os retalhos listados.</label>}
    <ErrorBox text={error}/>
  </Modal>;
}

// Ajuste de inventário: individual, com justificativa. Reservas e consumo não mudam.
export function AdjustQuantity({item, onDone, onCancel}: {item: any; onDone: (msg: string) => void; onCancel: () => void}) {
  const [qty, setQty] = useState(String(item.quantity)), [reason, setReason] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const n = Number(qty), ok = Number.isInteger(n) && n >= 1 && n !== Number(item.quantity) && n >= Number(item.reserved) && reason.trim().length >= REASON_MIN;
  async function save() {
    setBusy(true); setError('');
    try { await postOperation({action: 'adjust_quantity', itemId: item.id, expected: item.quantity, quantity: n, reason}); onDone(`Quantidade ajustada: ${item.quantity} → ${n}.`); }
    catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  return <Modal title="Ajuste de inventário" onClose={() => !busy && onCancel()} footer={<>
    <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancelar</button>
    <button type="button" className="primary" disabled={busy || !ok} onClick={save}>{busy ? 'Salvando…' : 'Salvar ajuste'}</button></>}>
    <p className="muted">Chapa <span className="stock-mono">{shortId(item.id)}</span> · quantidade atual <b>{item.quantity}</b>{Number(item.reserved) ? ` · ${item.reserved} reservada(s) em planos de corte` : ''}.
      O ajuste corrige o estoque físico; reservas, cortes e a quantidade de entrada do lote não mudam.</p>
    <label className="field"><span>Nova quantidade <b>*</b></span><input type="number" min={Math.max(1, Number(item.reserved))} step={1} value={qty} onChange={e => setQty(e.target.value)}/></label>
    {Number.isInteger(n) && n < Number(item.reserved) && <p className="sheet-warning"><AlertCircle size={15}/>Não pode ficar abaixo do reservado ({item.reserved}).</p>}
    <label className="field"><span>Justificativa <b>*</b> <small>(mínimo de {REASON_MIN} caracteres)</small></span>
      <textarea rows={3} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} placeholder="Ex.: inventário físico de 28/10, uma chapa encontrada na gaveta A-03"/></label>
    <ErrorBox text={error}/>
  </Modal>;
}

// Correção administrativa de espessura, medidas, material ou liga (material com vínculos). Espessura, material e liga
// corrigidos na chapa-mãe valem para todos os retalhos derivados: a lista vem do servidor e precisa ser confirmada.
export function AdminCorrection({item, column, catalogs, onDone, onCancel}: {item: any; column: SheetColumn; catalogs: Catalogs; onDone: (msg: string) => void; onCancel: () => void}) {
  const field = column.field!, isMaterial = field === 'material' || field === 'alloy';
  const actives = (l: any[]) => l.filter(x => Number(x.active) === 1 || x.active === true);
  const currentMaterial = catalogs.materials.find(m => m.name === item.material);
  const [materialId, setMaterialId] = useState(currentMaterial?.id ?? ''), [value, setValue] = useState('');
  const alloys = actives(catalogs.alloys).filter(a => a.material_id === materialId);
  const [alloyId, setAlloyId] = useState(catalogs.alloys.find(a => a.material_id === currentMaterial?.id && a.name === item.alloy)?.id ?? '');
  const [reason, setReason] = useState(''), [checked, setChecked] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [impact, setImpact] = useState<any>(null);
  const fields = isMaterial ? ['material', 'alloy'] : [field];
  useEffect(() => {
    getJson(`/api/inventory/impact?itemId=${encodeURIComponent(item.id)}&fields=${fields.join(',')}&mode=correcao`).then(setImpact, (e: any) => setError(e.message));
  }, [item.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const lock = impact ? fields.map(f => impact.locks[f]).find(Boolean) : null;
  const changes = isMaterial
    ? [...(materialId && materialId !== currentMaterial?.id ? [{field: 'material', expected: item.material, value: materialId}] : []),
       ...(alloyId && catalogs.alloys.find(a => a.id === alloyId)?.name !== item.alloy ? [{field: 'alloy', expected: item.alloy, value: alloyId}] : [])]
    : value ? [{field, expected: item[field], value}] : [];
  const ok = impact && !lock && changes.length > 0 && reason.trim().length >= REASON_MIN && checked && (!isMaterial || alloyId);
  async function save() {
    setBusy(true); setError('');
    try {
      await postOperation({action: 'admin_correction', itemId: item.id, changes, reason, confirmAffected: impact.affected.map((a: any) => a.id)});
      onDone(`Correção administrativa salva em ${impact.affected.length} registro(s).`);
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  return <Modal wide title="Correção administrativa" onClose={() => !busy && onCancel()} footer={<>
    <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancelar</button>
    <button type="button" className="primary" disabled={busy || !ok} onClick={save}>{busy ? 'Salvando…' : 'Salvar correção'}</button></>}>
    <p className="muted">Use para corrigir um dado registrado errado em material com plano, corte ou retalhos. Planos, cortes, quantidades,
      códigos e vínculos não mudam. Fica registrada com a justificativa.</p>
    {lock && <p className="sheet-warning"><AlertCircle size={15}/>{lock}</p>}
    <div className="form-grid">
      {isMaterial && <>
        <label className="field"><span>Material</span><select value={materialId} onChange={e => { setMaterialId(e.target.value); setAlloyId(''); }}>
          {actives(catalogs.materials).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
        <label className="field"><span>Liga <b>*</b></span><select value={alloyId} onChange={e => setAlloyId(e.target.value)}>
          <option value="">Selecione</option>{alloys.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label></>}
      {field === 'thickness' && <label className="field"><span>Espessura (mm) · atual {fmtNumber(item.thickness)}</span><select value={value} onChange={e => setValue(e.target.value)}>
        <option value="">Selecione</option>{actives(catalogs.thicknesses).map(t => <option key={t.id} value={t.id}>{fmtNumber(t.value)}</option>)}</select></label>}
      {(field === 'width' || field === 'height') && <label className="field"><span>{FIELD_NAMES[field]} (mm) · atual {fmtNumber(item[field])}</span>
        <input type="number" min={1} step="any" value={value} onChange={e => setValue(e.target.value)}/></label>}
    </div>
    {impact && <><h3 className="sheet-subtitle">Registros que serão corrigidos ({impact.affected.length})</h3>
      <table className="sheet-mini"><thead><tr><th>Código</th><th>Registro</th><th>Material</th><th>Liga</th><th>Esp.</th><th>Gaveta</th><th>Situação</th></tr></thead>
        <tbody>{impact.affected.map((a: any) => <tr key={a.id}><td className="stock-mono" title={a.id}>{shortId(a.id)}</td><td>{a.role}</td><td>{a.material}</td><td>{a.alloy}</td>
          <td>{fmtNumber(a.thickness)}</td><td>{a.location}</td><td>{a.status === 'returned' ? 'Devolvido' : Number(a.quantity) > 0 ? `${a.quantity} un.` : 'Consumido'}</td></tr>)}</tbody></table></>}
    <label className="field"><span>Justificativa <b>*</b> <small>(mínimo de {REASON_MIN} caracteres)</small></span>
      <textarea rows={3} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} placeholder="Ex.: certificado do fornecedor indica 6,35 mm; a entrada foi registrada com 6 mm"/></label>
    <label className="sheet-check"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
      Confirmo a lista acima e que esta correção não muda o que foi fisicamente cortado.</label>
    <ErrorBox text={error}/>
  </Modal>;
}

// Histórico somente leitura: de uma célula (chapa + coluna) ou completo da chapa. Sempre pelo código da chapa.
export function HistoryDialog({item, column, onClose}: {item: any; column: SheetColumn | null; onClose: () => void}) {
  const [data, setData] = useState<any>(null), [error, setError] = useState('');
  useEffect(() => {
    const q = `itemId=${encodeURIComponent(item.id)}` + (column ? `&column=${encodeURIComponent(column.key)}` : '');
    getJson('/api/inventory/history?' + q).then(setData, (e: any) => setError(e.message));
  }, [item.id, column?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const title = column ? `Histórico de edições · ${column.title}` : 'Histórico completo da chapa';
  const changes = data?.changes ?? [];
  return <Modal wide title={title} onClose={onClose} footer={<button type="button" className="secondary" onClick={onClose}>Fechar</button>}>
    <p className="muted">Chapa <span className="stock-mono" title={item.id}>{item.id}</span> · somente consulta, nada pode ser alterado ou apagado aqui.</p>
    <ErrorBox text={error}/>
    {!data && !error && <p className="muted">Carregando…</p>}
    {data && !column && data.label && <p className={'sheet-label-status' + (data.label.pending ? ' pending' : '')}>Etiqueta: versão {data.label.version}
      {data.label.pending ? ' · nova versão pendente de impressão e substituição' : data.label.lastReplaced ? ` · substituída em ${when(data.label.lastReplaced)}` : ''}</p>}
    {data && column && column.key === 'usage_date' && <p className="muted">A data de utilização não é editável: é gravada pela confirmação do corte (veja o histórico completo da chapa).</p>}
    {data && <>
      <h3 className="sheet-subtitle">Edições registradas ({changes.length})</h3>
      {!changes.length && <p className="muted">Nenhuma edição registrada{column ? ' para esta célula' : ''}. Alterações anteriores ao histórico de edições não têm o valor anterior registrado; {column ? 'o histórico completo da chapa mostra' : 'abaixo estão'} as movimentações que existem.</p>}
      {changes.length > 0 && <table className="sheet-mini sheet-history"><thead><tr><th>Data e hora</th><th>Usuário</th>{!column && <th>Campo</th>}<th>Anterior</th><th>Novo</th><th>Tipo</th><th>Justificativa</th></tr></thead>
        <tbody>{changes.map((c: any) => <tr key={c.operationId + c.field}>
          <td>{when(c.created)}</td><td>{c.actor}</td>{!column && <td>{FIELD_NAMES[c.field] ?? c.field}</td>}
          <td>{c.oldValue ?? '—'}</td><td><b>{c.newValue ?? '—'}</b></td>
          <td>{KIND[c.kind] ?? c.kind}{column && column.key !== c.field && FIELD_NAMES[c.field] ? ` · ${FIELD_NAMES[c.field]}` : ''}
            {c.scope === 'lote' && <small className="sheet-scope">Campo do lote · alterou {c.affectedItems.length} registro(s){c.affectedItems.length > 1 ? ': ' + c.affectedItems.map(shortId).join(', ') : ''}</small>}
            {c.affectsLabel && <small className="sheet-scope">Dado da etiqueta</small>}</td>
          <td>{c.reason ?? '—'}</td></tr>)}</tbody></table>}
      {!column && <><h3 className="sheet-subtitle">Movimentações ({data.events?.length ?? 0})</h3>
        <table className="sheet-mini"><thead><tr><th>Data e hora</th><th>Usuário</th><th>Descrição</th></tr></thead>
          <tbody>{(data.events ?? []).map((e: any) => <tr key={e.id}><td>{when(e.created)}</td><td>{e.actor}</td><td>{e.description}</td></tr>)}</tbody></table></>}
    </>}
  </Modal>;
}

// Menu do botão direito (funciona em qualquer célula, editável ou não).
export type MenuEntry = {label: string; onClick: () => void; disabled?: boolean; hint?: string; separator?: boolean};
export function ContextMenu({x, y, entries, onClose}: {x: number; y: number; entries: MenuEntry[]; onClose: () => void}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({left: x, top: y});
  useEffect(() => {
    const el = ref.current;
    if (el) setPos({left: Math.max(6, Math.min(x, window.innerWidth - el.offsetWidth - 6)), top: Math.max(6, Math.min(y, window.innerHeight - el.offsetHeight - 6))});
    el?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const outside = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    // A planilha rola sozinha para mostrar inteira a célula clicada; essa rolagem logo após abrir não fecha o menu.
    const openedAt = Date.now();
    const close = () => { if (Date.now() - openedAt > 400) onClose(); };
    document.addEventListener('pointerdown', outside); window.addEventListener('scroll', close, true); window.addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
  }, [x, y]); // eslint-disable-line react-hooks/exhaustive-deps
  const move = (e: KeyboardEvent, d: number) => {
    const list = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(i + d + list.length) % list.length]?.focus(); e.preventDefault();
  };
  return createPortal(<div ref={ref} className="sheet-menu" role="menu" style={pos}
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } if (e.key === 'ArrowDown') move(e, 1); if (e.key === 'ArrowUp') move(e, -1); }}
    onContextMenu={e => e.preventDefault()}>
    {entries.map((m, i) => m.separator ? <hr key={i}/> : <button key={i} type="button" role="menuitem" disabled={m.disabled} title={m.hint}
      onClick={() => { onClose(); m.onClick(); }}>{m.label}{m.hint && m.disabled && <small>{m.hint}</small>}</button>)}
  </div>, document.body);
}
