import {database} from '../../../lib/db';
import {corpoJson, obterUsuario, origemValida, podeExecutar, podeLer, registrarRecusa} from '../../../lib/auth/usuario';
import {applyOperation, friendlyError, readInventory} from './service';
export const dynamic='force-dynamic';
// As regras de gravação ficam em service.ts (iguais para SQLite e PostgreSQL); aqui só identificação, permissão e origem.
// A identidade vem de lib/auth/usuario.ts (IIS + Windows em produção, com contas do domínio ou locais; identidade fixa só no teste local).
export async function GET(request:Request){
  try {
    const user = await obterUsuario(request);

    if (!user) {
      return Response.json(
        { error: "Acesso não autorizado." },
        { status: 401 }
      );
    }
    if (!podeLer(user)) return Response.json({error:'Seu usuário não tem permissão para consultar o estoque.'},{status:403});

    return Response.json(await readInventory(database()));}catch(e:any){return Response.json({error:friendlyError(e)},{status:503});}}
export async function POST(request:Request){try{
 const user=await obterUsuario(request);if(!user){registrarRecusa('sem_identidade',request,null);return Response.json({error:'Entre na sua conta para registrar movimentações.'},{status:401});}
 if(!origemValida(request)){registrarRecusa('origem',request,user);return Response.json({error:'Origem inválida.'},{status:403});}
 if(!corpoJson(request)){registrarRecusa('formato',request,user);return Response.json({error:'Formato inválido: envie os dados em JSON.'},{status:415});}
 const raw=await request.json();
 if(!podeExecutar(user,(raw as any)?.action)){registrarRecusa('sem_permissao',request,user,(raw as any)?.action);return Response.json({error:'Seu usuário não tem permissão para esta operação.'},{status:403});}
 // O login (DOMINIO\usuario ou SERVIDOR\usuario) é gravado como "actor" em cada movimentação (service.ts usa email || userId).
 return Response.json(await applyOperation(database(),{userId:user.id,email:user.login},raw));
 }catch(e:any){return Response.json({error:friendlyError(e)},{status:400});}}
