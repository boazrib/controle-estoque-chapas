// Consultas SOMENTE DE LEITURA da planilha do estoque, com a mesma permissão de leitura da rota do estoque (podeLer):
//   history  ?itemId=…&column=…  histórico de edições de uma célula (chapa + coluna)
//   history  ?itemId=…           histórico completo da chapa (edições, movimentações e situação da etiqueta)
//   impact   ?itemId=…&fields=a,b&mode=edicao|correcao   travas e registros que uma gravação vai alterar
//   labels                        etiquetas com versão nova pendente de substituição
// Separado das rotas (app/api/inventory/*/route.ts) para ser testado sem o servidor Next.
import {podeLer, type UsuarioApp} from '../../../lib/auth/usuario';
import {readCellHistory, readItemHistory, readLabelStatus, readLabelStatuses} from './history';
import {editImpact} from './edit-service';
import {AUDIT_UNAVAILABLE, friendlyError, isMissingAuditTable} from './service';

export type QueryKind = 'history' | 'impact' | 'labels';
export type QueryResult = {status: number; body: any};

export async function runQuery(kind: QueryKind, url: URL, user: UsuarioApp | null, d: any): Promise<QueryResult> {
  if (!user) return {status: 401, body: {error: 'Acesso não autorizado.'}};
  if (!podeLer(user)) return {status: 403, body: {error: 'Seu usuário não tem permissão para consultar o estoque.'}};
  const get = (k: string) => (url.searchParams.get(k) ?? '').trim();
  try {
    if (kind === 'labels') return {status: 200, body: {labels: (await readLabelStatuses(d)).filter((l: {pending: boolean}) => l.pending)}};
    const itemId = get('itemId');
    if (!itemId) return {status: 400, body: {error: 'Informe o material (itemId).'}};
    if (kind === 'history') {
      const column = get('column');
      if (column) return {status: 200, body: await readCellHistory(d, itemId, column)};
      return {status: 200, body: {...await readItemHistory(d, itemId), label: await readLabelStatus(d, itemId)}};
    }
    const mode = get('mode') || 'edicao';
    if (mode !== 'edicao' && mode !== 'correcao') return {status: 400, body: {error: 'Modo inválido.'}};
    const fields = get('fields').split(',').map(f => f.trim()).filter(Boolean).slice(0, 20);
    if (!fields.length) return {status: 400, body: {error: 'Informe os campos (fields).'}};
    return {status: 200, body: await editImpact(d, itemId, fields, mode)};
  } catch (e: any) {
    if (isMissingAuditTable(e)) return {status: 503, body: {error: AUDIT_UNAVAILABLE.replace(' Nada foi gravado.', '')}};
    const msg = String(e?.message ?? '');
    if (/^Material não encontrado/.test(msg)) return {status: 404, body: {error: msg}};
    if (/^Coluna inválida/.test(msg)) return {status: 400, body: {error: msg}};
    return {status: 503, body: {error: friendlyError(e)}};
  }
}
