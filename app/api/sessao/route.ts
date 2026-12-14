import {obterUsuario, resumoSessao} from '../../../lib/auth/usuario';
export const dynamic='force-dynamic';
// Quem está identificado e o que pode fazer (para a tela exibir o usuário e ocultar o que não pode).
// Só leitura; a permissão de cada gravação é conferida de novo em /api/inventory.
export async function GET(request:Request){
  const user=await obterUsuario(request);
  if(!user)return Response.json({error:'Acesso não autorizado.'},{status:401,headers:{'cache-control':'no-store'}});
  return Response.json(resumoSessao(user),{headers:{'cache-control':'no-store'}});
}
