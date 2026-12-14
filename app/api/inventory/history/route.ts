import {database} from '../../../../lib/db';
import {obterUsuario} from '../../../../lib/auth/usuario';
import {runQuery} from '../queries';
export const dynamic = 'force-dynamic';
// Somente leitura: histórico de edições de uma célula (?itemId&column) ou completo da chapa (?itemId). Regras em queries.ts.
export async function GET(request: Request) {
  const r = await runQuery('history', new URL(request.url), await obterUsuario(request), database());
  return Response.json(r.body, {status: r.status});
}
