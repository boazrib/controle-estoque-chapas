import {database} from '../../../../lib/db';
import {obterUsuario} from '../../../../lib/auth/usuario';
import {runQuery} from '../queries';
export const dynamic = 'force-dynamic';
// Somente leitura: etiquetas com versão nova pendente de substituição. Regras em queries.ts.
export async function GET(request: Request) {
  const r = await runQuery('labels', new URL(request.url), await obterUsuario(request), database());
  return Response.json(r.body, {status: r.status});
}
