'use client';
// Etiqueta versionada (Etapa 4): a versão e a data entram na etiqueta impressa; o aviso de etiqueta pendente e o botão
// "Etiqueta física substituída" ficam só na tela (no-print). O código de rastreio impresso é sempre o id da chapa.
// Nada é impresso automaticamente. Sem a migração 0003 no banco, a versão não é mostrada (a etiqueta continua igual).
import {useCallback, useEffect, useState} from 'react';
import {AlertCircle} from 'lucide-react';
import {getJson, postOperation} from './stock-dialogs';

type Status = {version: number; pending: boolean; lastChange: string | null; lastReplaced: string | null};
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('pt-BR', {timeZone: 'America/Sao_Paulo'}) : '');

export function useLabelStatus(itemId: string) {
  const [status, setStatus] = useState<Status | null>(null), [unavailable, setUnavailable] = useState('');
  const reload = useCallback(() => {
    getJson('/api/inventory/history?itemId=' + encodeURIComponent(itemId)).then(d => { setStatus(d.label ?? null); setUnavailable(''); },
      (e: any) => { setStatus(null); setUnavailable(e.message); });
  }, [itemId]);
  useEffect(reload, [reload]);
  return {status, unavailable, reload};
}

// printLine: a linha "Versão N" impressa na etiqueta (dentro de .print-label); sem ela, só o aviso (ficha da chapa).
export function LabelStatus({itemId, printLine = true, onReplaced}: {itemId: string; printLine?: boolean; onReplaced?: () => void}) {
  const {status, unavailable, reload} = useLabelStatus(itemId);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function replaced() {
    if (!status || !window.confirm(`Confirma que a etiqueta física desta chapa foi trocada pela versão ${status.version}?`)) return;
    setBusy(true); setError('');
    try { await postOperation({action: 'label_replaced', itemId}); reload(); onReplaced?.(); }
    catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  return <>
    {printLine && status && <p className="label-version">Etiqueta versão {status.version}{status.version > 1 && status.lastChange ? ` · atualizada em ${day(status.lastChange)}` : ''}</p>}
    <div className="no-print label-status-bar">
      {status?.pending && <div className="sheet-warning label-pending" role="status"><AlertCircle size={15}/>
        <span>Dados da etiqueta mudaram: a etiqueta física desta chapa está desatualizada. Imprima a versão {status.version} e
          substitua a etiqueta física (o código de rastreio continua o mesmo).</span>
        <button type="button" className="secondary" disabled={busy} onClick={replaced}>{busy ? 'Registrando…' : 'Etiqueta física substituída'}</button></div>}
      {status && !status.pending && status.lastReplaced && <p className="muted">Etiqueta física substituída em {day(status.lastReplaced)} (versão {status.version}).</p>}
      {!status && unavailable && printLine && <p className="muted">Versão da etiqueta indisponível: {unavailable}</p>}
      {error && <p className="sheet-warning"><AlertCircle size={15}/>{error}</p>}
    </div>
  </>;
}
