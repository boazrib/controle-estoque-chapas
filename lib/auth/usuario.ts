// Identidade do usuário para as rotas da API. Dois modos, escolhidos por variável de ambiente:
//  - ESTOQUE_CHAPAS_AUTH=iis-windows: produção atrás do IIS. A identidade vem SÓ do registro em memória
//    preenchido por lib/auth/front-iis.mjs (servidor scripts/iis/servidor.mjs), depois de validar o token
//    do Windows repassado pelo IIS. Sem esse servidor (ex.: "next start" direto), ninguém entra.
//  - ESTOQUE_CHAPAS_MODO=teste-local: só no PC de desenvolvimento (identidade fixa colocada pelo proxy.ts).
//  - ESTOQUE_CHAPAS_MODO=demonstracao: só no pacote de DEMONSTRAÇÃO com dados fictícios (scripts/demo), servidor ligado
//    em 127.0.0.1 pela guarda do pacote. Identidade fixa "Demonstração", aceita só com o Host do próprio pacote.
// Sem nenhum deles, ou com o modo IIS junto de outro, ninguém entra (401).
import {getChatGPTUser} from '../../app/chatgpt-auth';

export type UsuarioApp = {
  origem: 'iis-windows' | 'teste-local' | 'demonstracao';
  id: string;        // SID no AD (estável mesmo se o login mudar); no teste local, o id fixo
  login: string;     // DOMINIO\usuario (gravado como "actor" nas movimentações); no teste local, o e-mail
  nome: string;
  grupos: readonly {sid: string; nome: string | null}[];
  papeis: readonly string[];
};

const CHAVE_REGISTRO = Symbol.for('estoque-chapas.auth.identidades-por-requisicao');
const CABECALHO_REQUISICAO = 'x-estoque-chapas-requisicao';

function modo(): 'iis-windows' | 'teste-local' | 'demonstracao' | null {
  const iis = process.env.ESTOQUE_CHAPAS_AUTH === 'iis-windows', local = process.env.ESTOQUE_CHAPAS_MODO === 'teste-local', demo = process.env.ESTOQUE_CHAPAS_MODO === 'demonstracao';
  if (iis && (local || demo)) { console.error('[estoque-chapas] Configuração inválida: ESTOQUE_CHAPAS_AUTH e ESTOQUE_CHAPAS_MODO definidos ao mesmo tempo. Acesso negado.'); return null; }
  return iis ? 'iis-windows' : local ? 'teste-local' : demo ? 'demonstracao' : null;
}
// Demonstração: só o endereço local do pacote (127.0.0.1 ou localhost na porta que o iniciar escolheu). Recusa outros
// Host (proteção contra "DNS rebinding"); a garantia real é a guarda do pacote ligar o servidor só em 127.0.0.1.
function hostDaDemonstracao(request: Request) {
  const porta = process.env.ESTOQUE_CHAPAS_DEMO_PORTA ?? '', host = (request.headers.get('host') ?? '').toLowerCase();
  return process.env.ESTOQUE_CHAPAS_BIND === '127.0.0.1' && /^\d{4,5}$/.test(porta) && (host === `127.0.0.1:${porta}` || host === `localhost:${porta}`);
}

export async function obterUsuario(request: Request): Promise<UsuarioApp | null> {
  const m = modo();
  if (m === 'iis-windows') {
    const registro = (globalThis as any)[CHAVE_REGISTRO] as Map<string, UsuarioApp> | undefined;
    const id = request.headers.get(CABECALHO_REQUISICAO);
    if (!registro || !id) return null;
    return registro.get(id) ?? null;
  }
  if (m === 'teste-local') {
    const u = await getChatGPTUser();
    return u ? {origem: 'teste-local', id: u.userId, login: u.email, nome: u.displayName, grupos: [], papeis: ['acesso-total']} : null;
  }
  if (m === 'demonstracao') {
    return hostDaDemonstracao(request) ? {origem: 'demonstracao', id: 'demonstracao', login: 'Demonstração', nome: 'Demonstração (dados fictícios)', grupos: [], papeis: ['acesso-total']} : null;
  }
  return null;
}

// Papéis (estrutura para permissões por grupo do AD; só valem se ESTOQUE_CHAPAS_AD_PAPEIS for configurado).
// Sem o arquivo de papéis, todo usuário autenticado recebe "acesso-total" (regra atual, inalterada).
const PAPEL_DA_ACAO: Record<string, string> = {
  catalog_save: 'cadastro', catalog_toggle: 'cadastro',
  entry: 'operacao', reserve: 'operacao', edit_reservation: 'operacao', cancel_reservation: 'operacao',
  cut: 'operacao', receive_return: 'operacao', no_return: 'operacao', ship: 'operacao',
  // Planilha do estoque: edição de células, ajuste de inventário e troca de etiqueta são operação; a correção
  // administrativa (material com vínculos, aplicada também aos retalhos) exige o papel de administração.
  edit_item: 'operacao', adjust_quantity: 'operacao', label_replaced: 'operacao', admin_correction: 'administracao',
};
const total = (u: UsuarioApp) => u.papeis.includes('acesso-total') || u.papeis.includes('administracao');
export const podeLer = (u: UsuarioApp) => u.papeis.length > 0;
export function podeExecutar(u: UsuarioApp, acao: unknown) {
  if (total(u)) return true;
  const papel = PAPEL_DA_ACAO[String(acao)];
  return !!papel && u.papeis.includes(papel);
}

// Proteção contra envio a partir de outro site (CSRF), em TODOS os modos e para toda gravação.
// Com Windows Authentication o navegador se autentica sozinho, então não basta "estar logado":
//  1. Origin OBRIGATÓRIO (todo navegador atual o envia em POST) e igual ao endereço do app:
//     modo IIS: um dos endereços de ESTOQUE_CHAPAS_ORIGEM_PUBLICA; teste local: http e o mesmo Host
//     (request.url não serve para o host: no next start ele é normalizado para localhost);
//  2. Sec-Fetch-Site, quando o navegador o envia, precisa ser "same-origin";
//  3. corpo em application/json: outro site só conseguiria enviar JSON com permissão CORS, que o app não dá.
export function origemValida(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  if (modo() === 'iis-windows') {
    const permitidas = (process.env.ESTOQUE_CHAPAS_ORIGEM_PUBLICA ?? '').split(',').map(s => s.trim().replace(/\/$/, '').toLowerCase()).filter(Boolean);
    try { return permitidas.includes(new URL(origin).origin); } catch { return false; }
  }
  try { const o = new URL(origin); return o.protocol === 'http:' && o.host === (request.headers.get('host') ?? '').toLowerCase(); } catch { return false; }
}
export const corpoJson = (request: Request) => /^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '');

// Registro de recusas no log do servidor (uma linha JSON; sem corpo da requisição nem segredos). As gravações
// aceitas ficam no histórico do banco (events.actor); as recusas de autenticação, no log da camada IIS.
export function registrarRecusa(motivo: string, request: Request, u: UsuarioApp | null, acao?: unknown) {
  console.warn(JSON.stringify({momento: new Date().toISOString(), evento: 'gravacao_recusada', motivo, login: u?.login ?? null,
    acao: typeof acao === 'string' ? acao.slice(0, 40) : null, origin: (request.headers.get('origin') ?? '').slice(0, 100) || null,
    fetchSite: request.headers.get('sec-fetch-site'), contentType: (request.headers.get('content-type') ?? '').slice(0, 60) || null}));
}

// Resumo para a tela (quem está identificado e o que pode fazer). A tela só usa isto para exibir/ocultar;
// a permissão é sempre conferida de novo no servidor, em cada gravação.
export function resumoSessao(u: UsuarioApp) {
  return {login: u.login, nome: u.nome, origem: u.origem, papeis: [...u.papeis],
    permissoes: {consultar: podeLer(u), operar: podeExecutar(u, 'entry'), cadastrar: podeExecutar(u, 'catalog_save')}};
}
