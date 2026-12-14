// Entrada do servidor de produção atrás do IIS (sem dependência do Windows: o leitor de token é injetado).
// Cadeia de confiança (ver README.md):
//  1. IIS autentica o usuário no AD (Windows Authentication, acesso anônimo DESLIGADO).
//  2. O ASP.NET Core Module inicia este processo, que só escuta em 127.0.0.1 numa porta sorteada pelo IIS,
//     e envia em cada requisição o token de pareamento (MS-ASPNETCORE-TOKEN = variável ASPNETCORE_TOKEN,
//     que só o IIS e este processo conhecem) e o handle do token do Windows (MS-ASPNETCORE-WINAUTHTOKEN).
//  3. Aqui: sem pareamento correto, a requisição é recusada SEM tocar no handle. Com pareamento, o
//     usuário é lido do token pelo Windows, validado (domínio, tipo de conta, grupo de acesso) e o handle
//     é fechado. Todos os cabeçalhos de identidade recebidos são apagados.
//  4. A identidade fica num registro em memória deste processo, indexado por um número aleatório de
//     256 bits que só existe durante a requisição; a rota da API (lib/auth/usuario.ts) busca por ele.
//     Um cabeçalho forjado pelo navegador não encontra nada no registro.
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';

export const CHAVE_REGISTRO = Symbol.for('estoque-chapas.auth.identidades-por-requisicao');
export const CABECALHO_REQUISICAO = 'x-estoque-chapas-requisicao';
export const PAPEIS = ['leitura', 'operacao', 'cadastro', 'administracao'];
const SID = /^S-1-\d+(-\d+)+$/;
// Contas que nunca representam um funcionário: anônimo, IUSR, sistema local, serviço local/de rede,
// contas virtuais dos pools do IIS (S-1-5-82-*).
const SIDS_DE_SERVICO = new Set(['S-1-5-7', 'S-1-5-17', 'S-1-5-18', 'S-1-5-19', 'S-1-5-20']);

const lista = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const chaveConta = s => (SID.test(s) ? s.toUpperCase() : s.toLowerCase());

// Lê e valida a configuração. Qualquer problema impede o servidor de iniciar.
export function lerConfiguracao(env) {
  const erros = [];
  if (env.ESTOQUE_CHAPAS_AUTH !== 'iis-windows') erros.push('ESTOQUE_CHAPAS_AUTH precisa ser "iis-windows".');
  if (env.ESTOQUE_CHAPAS_MODO) erros.push('ESTOQUE_CHAPAS_MODO (modo de teste local) não pode estar definido no servidor. Confira se não há .env.local na pasta do app.');
  const porta = Number(env.ASPNETCORE_PORT);
  if (!Number.isInteger(porta) || porta < 1 || porta > 65535) erros.push('ASPNETCORE_PORT ausente ou inválida: o servidor deve ser iniciado pelo IIS (ASP.NET Core Module).');
  const tokenPareamento = String(env.ASPNETCORE_TOKEN ?? '');
  if (tokenPareamento.length < 16) erros.push('ASPNETCORE_TOKEN ausente: o servidor deve ser iniciado pelo IIS (ASP.NET Core Module).');
  if (env.ASPNETCORE_APPL_PATH && env.ASPNETCORE_APPL_PATH !== '/') erros.push('O app precisa ficar na raiz do site do IIS (ASPNETCORE_APPL_PATH="/"), não num subdiretório.');
  const dominios = new Set(lista(env.ESTOQUE_CHAPAS_AD_DOMINIOS).map(d => d.toLowerCase()));
  if (!dominios.size) erros.push('ESTOQUE_CHAPAS_AD_DOMINIOS vazio: informe o(s) nome(s) NetBIOS do domínio, ex.: EMPRESA.');
  for (const d of dominios) if (!/^[a-z0-9._-]{1,64}$/.test(d)) erros.push(`Domínio inválido em ESTOQUE_CHAPAS_AD_DOMINIOS: ${d}`);
  const origens = new Set();
  for (const o of lista(env.ESTOQUE_CHAPAS_ORIGEM_PUBLICA)) {
    try { const u = new URL(o); if (!['http:', 'https:'].includes(u.protocol) || u.origin !== o.replace(/\/$/, '').toLowerCase()) throw 0; origens.add(u.origin); }
    catch { erros.push(`Origem inválida em ESTOQUE_CHAPAS_ORIGEM_PUBLICA: ${o} (use só protocolo e nome, ex.: https://estoquechapas.empresa.local)`); }
  }
  if (!origens.size) erros.push('ESTOQUE_CHAPAS_ORIGEM_PUBLICA vazio: informe o endereço do site como o navegador o vê, ex.: https://estoquechapas.empresa.local');
  // Negar por padrão: só entra quem está no grupo de acesso (do domínio ou, sem domínio, um grupo local do servidor).
  const grupoAcesso = env.ESTOQUE_CHAPAS_AD_GRUPO_ACESSO ? chaveConta(env.ESTOQUE_CHAPAS_AD_GRUPO_ACESSO.trim()) : null;
  if (!grupoAcesso) erros.push('ESTOQUE_CHAPAS_AD_GRUPO_ACESSO vazio: informe o grupo cujos membros podem usar o app (DOMINIO\\Grupo, SERVIDOR\\Grupo ou SID).');
  else if (!SID.test(grupoAcesso) && !grupoAcesso.includes('\\')) erros.push('ESTOQUE_CHAPAS_AD_GRUPO_ACESSO deve ser DOMINIO\\Grupo, SERVIDOR\\Grupo ou um SID.');
  let papeis = null;
  if (env.ESTOQUE_CHAPAS_AD_PAPEIS) {
    try { papeis = lerPapeis(JSON.parse(readFileSync(env.ESTOQUE_CHAPAS_AD_PAPEIS, 'utf8'))); }
    catch (e) { erros.push(`Arquivo de papéis (ESTOQUE_CHAPAS_AD_PAPEIS) inválido: ${e.message}`); }
  }
  if (erros.length) throw new Error(erros.join('\n'));
  return {porta, tokenPareamento, dominios, origens, grupoAcesso, papeis};
}

// Mapa papel -> grupos do AD (nome DOMINIO\Grupo ou SID). Só é usado se o arquivo for configurado.
export function lerPapeis(json) {
  if (!json || typeof json !== 'object' || json.versao !== 1 || typeof json.papeis !== 'object') throw new Error('esperado {"versao": 1, "papeis": {...}}');
  const r = {};
  for (const [papel, grupos] of Object.entries(json.papeis)) {
    if (!PAPEIS.includes(papel)) throw new Error(`papel desconhecido: ${papel} (válidos: ${PAPEIS.join(', ')})`);
    if (!Array.isArray(grupos) || grupos.some(g => typeof g !== 'string' || !(SID.test(g) || g.includes('\\')))) throw new Error(`papel ${papel}: use uma lista de "DOMINIO\\\\Grupo" ou SIDs`);
    r[papel] = new Set(grupos.map(chaveConta));
  }
  return r;
}

// Os dois cenários usam o mesmo código: contas do domínio (AD) ou contas locais do servidor (sem domínio).
// Contas locais aparecem como SERVIDOR\usuario, então o "domínio" configurado é o nome do computador.
export function descreverCenario(config, computador = '') {
  const pc = String(computador).toLowerCase(), locais = [...config.dominios].filter(d => d === pc);
  const cenario = !locais.length ? 'dominio' : locais.length === config.dominios.size ? 'contas-locais' : 'misto';
  const avisos = [];
  if ([...config.origens].some(o => o.startsWith('http:')))
    avisos.push(cenario === 'dominio' ? 'Endereço sem HTTPS: o conteúdo das telas trafega sem criptografia.'
      : 'Endereço sem HTTPS com contas locais: o navegador pede a senha e a autenticação NTLM fica exposta à captura. Use HTTPS.');
  if (cenario === 'misto') avisos.push('Contas locais e do domínio aceitas ao mesmo tempo: confira se é intencional (fase de transição).');
  return {cenario, avisos};
}

export function papeisDoUsuario(papeis, ident) {
  if (!papeis) return ['acesso-total']; // sem arquivo de papéis: regra atual (todo usuário autenticado pode tudo)
  const chaves = new Set([ident.sid, ident.login && ident.login.toLowerCase(), ...ident.grupos.flatMap(g => [g.sid, g.nome && g.nome.toLowerCase()])].filter(Boolean));
  return PAPEIS.filter(p => [...(papeis[p] ?? [])].some(g => chaves.has(g)));
}

// Número do handle como o ASP.NET Core Module envia: hexadecimal que cabe num int de 32 bits (o próprio
// ASP.NET Core lê com int.TryParse(..., NumberStyles.HexNumber)). Recusa pseudo-handles e valores "negativos"
// (ex.: FFFFFFFC = -4, que significaria o token DESTE processo), zero e números que não são múltiplos de 4.
export function lerHandle(v) {
  const m = typeof v === 'string' && /^(?:0x)?0*([0-9a-f]{1,8})$/i.exec(v);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return n > 0 && n < 0x80000000 && n % 4 === 0 ? n : null;
}

function iguais(a, b) {
  const ha = createHash('sha256').update(String(a ?? '')).digest(), hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb) && String(a ?? '') === String(b);
}

const PROIBIDO = /^(ms-aspnetcore-|x-estoque-chapas-|oai-authenticated-)|^authorization$/i;
function apagarCabecalhosDeIdentidade(req) {
  for (const k of Object.keys(req.headers)) if (PROIBIDO.test(k)) delete req.headers[k];
  const raw = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (!PROIBIDO.test(req.rawHeaders[i])) raw.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
  req.rawHeaders.length = 0; req.rawHeaders.push(...raw);
}

export function criarFront({config, lerToken, fecharHandle, sidsProibidos = new Set(), registro, proximo, log = () => {}, aoDesligar = () => {}}) {
  return function front(req, res) {
    const caminho = String(req.url ?? '').split('?')[0].slice(0, 200);
    const recusar = (status, motivo, mensagem, extra = {}) => {
      log({evento: 'acesso_recusado', motivo, status, metodo: req.method, caminho, ...extra});
      // Navegador abrindo uma página: mensagem legível; API: JSON (a tela mostra o campo "error").
      if (/text\/html/.test(String(req.headers.accept ?? '')) && !caminho.startsWith('/api/')) {
        const m = mensagem.replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
        res.writeHead(status, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'});
        return res.end(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Estoque de Chapas</title><body style="font-family:Arial,sans-serif;margin:15vh auto;max-width:520px;color:#202b24"><h1 style="font-size:20px">Estoque de Chapas</h1><p>${m}</p><p style="color:#7a827c;font-size:13px">Se você precisa de acesso, fale com o responsável pelo sistema.</p></body></html>`);
      }
      res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
      res.end(JSON.stringify({error: mensagem}));
    };
    try {
      // 1. Só o IIS conhece o token de pareamento. Sem ele, NADA do que veio na requisição é usado.
      if (!iguais(req.headers['ms-aspnetcore-token'], config.tokenPareamento)) return recusar(400, 'pareamento', 'Requisição recusada.');
      // Aviso de desligamento do IIS (mesma regra do ASP.NET Core: POST /iisintegration, MS-ASPNETCORE-EVENT: shutdown).
      if (req.method === 'POST' && caminho.toLowerCase() === '/iisintegration' && String(req.headers['ms-aspnetcore-event']).toLowerCase() === 'shutdown') {
        res.writeHead(202); res.end(); aoDesligar(); return;
      }
      // 2. Token do Windows duplicado pelo IIS para este processo.
      const bruto = req.headers['ms-aspnetcore-winauthtoken'], handle = lerHandle(bruto);
      if (handle === null) return recusar(401, bruto ? 'handle_invalido' : 'sem_token_windows', 'Acesso não autorizado.');
      let ident;
      try { ident = lerToken(handle); }
      catch { return recusar(401, 'token_invalido', 'Acesso não autorizado.'); }
      finally { fecharHandle(handle); }
      // 3. Só contas de usuário do(s) domínio(s) configurado(s).
      if (SIDS_DE_SERVICO.has(ident.sid) || ident.sid.startsWith('S-1-5-82-') || sidsProibidos.has(ident.sid) || !ident.contaDeUsuario || !ident.login)
        return recusar(403, 'conta_nao_permitida', 'Esta conta não pode usar o Estoque de Chapas.', {sid: ident.sid});
      if (!config.dominios.has(String(ident.dominio).toLowerCase()))
        return recusar(403, 'dominio_nao_permitido', 'Esta conta não pertence ao domínio autorizado.', {login: ident.login});
      if (config.grupoAcesso && !(ident.grupos.some(g => g.sid === config.grupoAcesso || (g.nome && g.nome.toLowerCase() === config.grupoAcesso))))
        return recusar(403, 'fora_do_grupo_de_acesso', 'Seu usuário não está no grupo de acesso ao Estoque de Chapas.', {login: ident.login});
      // 4. Entrega a identidade à aplicação.
      apagarCabecalhosDeIdentidade(req);
      const id = randomBytes(32).toString('base64url');
      registro.set(id, Object.freeze({origem: 'iis-windows', id: ident.sid, sid: ident.sid, login: ident.login, nome: ident.login,
        grupos: Object.freeze(ident.grupos.map(g => Object.freeze({...g}))), papeis: Object.freeze(papeisDoUsuario(config.papeis, ident))}));
      req.headers[CABECALHO_REQUISICAO] = id;
      req.rawHeaders.push(CABECALHO_REQUISICAO, id);
      res.once('close', () => registro.delete(id));
      Promise.resolve(proximo(req, res)).catch(e => {
        log({evento: 'erro_interno', caminho, mensagem: String(e?.message ?? e).slice(0, 300)});
        if (!res.headersSent) { res.writeHead(500, {'content-type': 'application/json; charset=utf-8'}); res.end(JSON.stringify({error: 'Erro interno.'})); } else res.destroy();
      });
    } catch (e) {
      log({evento: 'erro_interno', caminho, mensagem: String(e?.message ?? e).slice(0, 300)});
      if (!res.headersSent) { res.writeHead(500, {'content-type': 'application/json; charset=utf-8'}); res.end(JSON.stringify({error: 'Erro interno.'})); }
    }
  };
}
