// Testes da autenticação IIS/Windows sem IIS e sem servidor Next:
//  - leitura REAL de token do Windows (token da sessão de quem roda o teste; nada é alterado no Windows);
//  - validação da configuração, do número do handle e da camada de entrada (front) com leitor simulado;
//  - lib/auth/usuario.ts (registro em memória, papéis e Origin).
// Uso: npm run test:auth-iis
import http from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {ok, igual, teste, resultadosDosTestes, SAIDA} from './apoio.mjs';
import {lerToken, fecharHandle, sidDoProcesso, TokenInvalido} from '../lib/auth/windows-token.mjs';
import {criarFront, lerConfiguracao, lerHandle, papeisDoUsuario, lerPapeis, CABECALHO_REQUISICAO, CHAVE_REGISTRO} from '../lib/auth/front-iis.mjs';
import {tokenProprio, eventoProprio, fechar} from './apoio-windows.mjs';

const [whoLogin, whoSid] = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {encoding: 'utf8'}).trim().split(',').map(s => s.replace(/"/g, ''));
const DOMINIO = whoLogin.split('\\')[0];
const ENV = {ESTOQUE_CHAPAS_AUTH: 'iis-windows', ASPNETCORE_PORT: '5123', ASPNETCORE_TOKEN: 'a'.repeat(32), ESTOQUE_CHAPAS_AD_DOMINIOS: DOMINIO, ESTOQUE_CHAPAS_ORIGEM_PUBLICA: 'https://estoquechapas.teste.invalid', ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: 'S-1-5-21-1-2-3-2001'};
const erroDe = fn => { try { fn(); return null; } catch (e) { return e; } };

await teste('W1: token real da sessão: SID, login e grupos vêm do Windows', () => {
  const h = tokenProprio();
  try {
    const t = lerToken(h);
    igual(t.sid, whoSid, 'SID igual ao de "whoami /user"');
    igual(t.login.toLowerCase(), whoLogin.toLowerCase(), 'login DOMINIO\\usuario igual ao de whoami');
    ok(t.contaDeUsuario, 'tipo de conta: usuário');
    ok(t.grupos.some(g => g.sid === 'S-1-1-0') && t.grupos.some(g => g.sid === 'S-1-5-11'), 'grupos Todos (S-1-1-0) e Usuários autenticados (S-1-5-11)', t.grupos.map(g => g.sid));
    ok(t.grupos.every(g => /^S-1-/.test(g.sid)), 'todos os grupos com SID');
    ok(!t.grupos.some(g => g.sid.startsWith('S-1-5-5-')), 'SID da sessão de logon excluído');
    igual(sidDoProcesso(), whoSid, 'sidDoProcesso() = conta que roda o processo');
  } finally { ok(fecharHandle(h), 'fecharHandle fecha o handle'); }
  ok(!fechar(h), 'handle já fechado (segundo CloseHandle falha)');
});

await teste('W2: handle que não é token, ou inexistente, é recusado sem derrubar o processo', () => {
  const ev = eventoProprio();
  try { ok(erroDe(() => lerToken(ev)) instanceof TokenInvalido, 'handle de evento recusado'); } finally { fechar(ev); }
  ok(erroDe(() => lerToken(0x7ffffff0)) instanceof TokenInvalido, 'handle inexistente recusado');
});

await teste('W3: número do handle (cabeçalho MS-ASPNETCORE-WINAUTHTOKEN)', () => {
  igual(['1a4', '0x1A4', '4', '000001A4', '00000000000001a4', '7ffffffc'].map(lerHandle), [0x1a4, 0x1a4, 4, 0x1a4, 0x1a4, 0x7ffffffc], 'hexadecimal aceito (com zeros à esquerda)');
  igual(['', '0', '00000000', '1a5', 'zz', '-4', 'fffffffc', '80000000', 'fffffffffffffffc', '1fffffffc', '1a4, 1a8', ' 1a4', undefined, null].map(lerHandle),
    Array(14).fill(null), 'pseudo-handles, negativos em 32 bits, vazios, duplicados e lixo recusados');
});

await teste('C1: configuração: válida e cada erro impede a subida', () => {
  const c = lerConfiguracao(ENV);
  igual([c.porta, [...c.dominios], [...c.origens], c.grupoAcesso, c.papeis], [5123, [DOMINIO.toLowerCase()], ['https://estoquechapas.teste.invalid'], 'S-1-5-21-1-2-3-2001', null], 'configuração lida');
  const casos = [
    [{ESTOQUE_CHAPAS_AUTH: undefined}, /ESTOQUE_CHAPAS_AUTH/], [{ESTOQUE_CHAPAS_MODO: 'teste-local'}, /ESTOQUE_CHAPAS_MODO/],
    [{ASPNETCORE_PORT: undefined}, /ASPNETCORE_PORT/], [{ASPNETCORE_TOKEN: 'curto'}, /ASPNETCORE_TOKEN/],
    [{ASPNETCORE_APPL_PATH: '/laser/'}, /raiz do site/], [{ESTOQUE_CHAPAS_AD_DOMINIOS: ''}, /ESTOQUE_CHAPAS_AD_DOMINIOS/],
    [{ESTOQUE_CHAPAS_AD_DOMINIOS: 'EMP RESA'}, /Domínio inválido/], [{ESTOQUE_CHAPAS_ORIGEM_PUBLICA: ''}, /ESTOQUE_CHAPAS_ORIGEM_PUBLICA/],
    [{ESTOQUE_CHAPAS_ORIGEM_PUBLICA: 'https://x.invalid/app'}, /Origem inválida/], [{ESTOQUE_CHAPAS_ORIGEM_PUBLICA: 'ftp://x.invalid'}, /Origem inválida/],
    [{ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: 'SemDominio'}, /GRUPO_ACESSO/], [{ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: undefined}, /GRUPO_ACESSO vazio/], [{ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: '  '}, /GRUPO_ACESSO vazio/], [{ESTOQUE_CHAPAS_AD_PAPEIS: path.join(SAIDA, 'nao-existe.json')}, /papéis/],
  ];
  for (const [mudanca, re] of casos) { const e = erroDe(() => lerConfiguracao({...ENV, ...mudanca})); ok(e && re.test(e.message), 'recusado: ' + JSON.stringify(mudanca), e?.message); }
  ok(lerConfiguracao({...ENV, ASPNETCORE_APPL_PATH: '/'}), 'ASPNETCORE_APPL_PATH="/" aceito');
});

await teste('C2: arquivo de papéis (grupos do AD -> papéis)', () => {
  mkdirSync(SAIDA, {recursive: true});
  const arq = path.join(SAIDA, 'papeis.json');
  writeFileSync(arq, JSON.stringify({versao: 1, papeis: {operacao: ['EMPRESA\\EC-Operadores', 'S-1-5-32-545'], cadastro: ['EMPRESA\\EC-Cadastro']}}));
  const c = lerConfiguracao({...ENV, ESTOQUE_CHAPAS_AD_PAPEIS: arq});
  const ident = {sid: 'S-1-5-21-1-2-3-1001', login: 'EMPRESA\\joao', grupos: [{sid: 'S-1-5-21-1-2-3-2001', nome: 'EMPRESA\\ec-operadores'}]};
  igual(papeisDoUsuario(c.papeis, ident), ['operacao'], 'grupo por nome (sem diferenciar maiúsculas)');
  igual(papeisDoUsuario(c.papeis, {...ident, grupos: [{sid: 'S-1-5-32-545', nome: null}]}), ['operacao'], 'grupo por SID');
  igual(papeisDoUsuario(c.papeis, {...ident, grupos: []}), [], 'sem grupo: sem papel');
  igual(papeisDoUsuario(null, ident), ['acesso-total'], 'sem arquivo: acesso-total (regra atual)');
  for (const errado of [{versao: 2, papeis: {}}, {versao: 1, papeis: {chefe: ['A\\B']}}, {versao: 1, papeis: {operacao: ['SemBarra']}}, {versao: 1, papeis: {operacao: 'A\\B'}}])
    ok(erroDe(() => lerPapeis(errado)), 'arquivo recusado: ' + JSON.stringify(errado));
});

// ---------- camada de entrada com leitor de token simulado, num servidor HTTP real
async function comFront(opcoes, fn) {
  const chamadas = {lerToken: [], fechar: [], proximo: []}, registro = new Map(), logs = [];
  const tokens = opcoes.tokens ?? {};
  const front = criarFront({
    config: opcoes.config ?? lerConfiguracao(ENV), registro, log: o => logs.push(o), sidsProibidos: new Set(['S-1-5-21-9-9-9-500']),
    lerToken: h => { chamadas.lerToken.push(h); const t = tokens[h]; if (!t) throw new TokenInvalido('x'); return t; },
    fecharHandle: h => { chamadas.fechar.push(h); return true; },
    proximo: (req, res) => {
      const id = req.headers[CABECALHO_REQUISICAO];
      chamadas.proximo.push({headers: {...req.headers}, raw: [...req.rawHeaders], identidade: registro.get(id)});
      res.writeHead(200, {'content-type': 'application/json'}); res.end('{"ok":true}');
    },
    aoDesligar: () => { chamadas.desligar = true; },
  });
  const srv = http.createServer(front);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const req = async (headers = {}, caminho = '/api/inventory', method = 'GET') => { const r = await fetch(base + caminho, {headers, method}); const texto = await r.text(); let corpo = null; try { corpo = JSON.parse(texto); } catch {} return {status: r.status, corpo, texto, tipo: r.headers.get('content-type')}; };
  try { await fn({req, chamadas, registro, logs}); } finally { await new Promise(r => srv.close(r)); }
}
const PAR = {'ms-aspnetcore-token': ENV.ASPNETCORE_TOKEN};
const JOAO = {sid: 'S-1-5-21-1-2-3-1001', login: `${DOMINIO}\\joao`, dominio: DOMINIO, conta: 'joao', contaDeUsuario: true, grupos: [{sid: 'S-1-5-21-1-2-3-2001', nome: `${DOMINIO}\\EC-Usuarios`}]};

await teste('F1: sem token de pareamento (acesso direto à porta do Node): recusado sem tocar no handle', () => comFront({tokens: {0x10: JOAO}}, async ({req, chamadas}) => {
  const forjados = {'ms-aspnetcore-winauthtoken': '10', 'oai-authenticated-user-id': 'x', 'oai-authenticated-user-email': 'chefe@x', [CABECALHO_REQUISICAO]: 'qualquer'};
  igual((await req(forjados)).status, 400, 'sem pareamento: 400');
  igual((await req({...forjados, 'ms-aspnetcore-token': 'b'.repeat(32)})).status, 400, 'pareamento errado: 400');
  igual((await req({...forjados, 'ms-aspnetcore-token': ENV.ASPNETCORE_TOKEN.slice(0, 31)})).status, 400, 'pareamento truncado: 400');
  igual([chamadas.lerToken.length, chamadas.fechar.length, chamadas.proximo.length], [0, 0, 0], 'handle não lido nem fechado; app não chamado');
}));

await teste('F2: pareamento correto, mas sem token do Windows ou com token inválido: 401', () => comFront({tokens: {0x10: JOAO}}, async ({req, chamadas}) => {
  igual((await req(PAR)).status, 401, 'sem MS-ASPNETCORE-WINAUTHTOKEN: 401');
  igual((await req({...PAR, 'ms-aspnetcore-winauthtoken': 'fffffffffffffffc'})).status, 401, 'pseudo-handle do próprio processo: 401');
  igual(chamadas.lerToken.length, 0, 'número inválido: handle não usado');
  igual((await req({...PAR, 'ms-aspnetcore-winauthtoken': '20'})).status, 401, 'handle que não é token: 401');
  igual(chamadas.fechar, [0x20], 'handle recebido do IIS fechado mesmo com erro');
  igual(chamadas.proximo.length, 0, 'app não chamado');
}));

await teste('F3: contas de serviço, do próprio pool, de outro domínio ou fora do grupo de acesso: 403', async () => {
  const t = {0x10: {...JOAO, sid: 'S-1-5-18', login: 'NT AUTHORITY\\SYSTEM', dominio: 'NT AUTHORITY'}, 0x14: {...JOAO, sid: 'S-1-5-82-1-2-3'},
    0x18: {...JOAO, sid: 'S-1-5-21-9-9-9-500'}, 0x1c: {...JOAO, contaDeUsuario: false}, 0x24: {...JOAO, login: 'OUTRO\\joao', dominio: 'OUTRO'}, 0x28: JOAO};
  await comFront({tokens: t}, async ({req, chamadas}) => {
    for (const h of ['10', '14', '18', '1c', '24']) igual((await req({...PAR, 'ms-aspnetcore-winauthtoken': h})).status, 403, 'recusado: handle ' + h);
    igual(chamadas.fechar.length, 5, 'todos os handles fechados');
    igual(chamadas.proximo.length, 0, 'app não chamado');
  });
  await comFront({tokens: t, config: lerConfiguracao({...ENV, ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: `${DOMINIO}\\EC-Outro`})}, async ({req}) =>
    {
      igual((await req({...PAR, 'ms-aspnetcore-winauthtoken': '28'})).status, 403, 'fora do grupo de acesso: 403');
      const pag = await req({...PAR, 'ms-aspnetcore-winauthtoken': '28', accept: 'text/html,application/xhtml+xml'}, '/');
      ok(pag.status === 403 && /text\/html/.test(pag.tipo) && /não está no grupo de acesso/.test(pag.texto), 'navegador abrindo a página: mensagem em HTML', pag);
      const api = await req({...PAR, 'ms-aspnetcore-winauthtoken': '28', accept: 'text/html'}, '/api/inventory');
      ok(/application\/json/.test(api.tipo) && /grupo de acesso/.test(api.corpo?.error), 'API continua em JSON', api);
    });
  await comFront({tokens: t, config: lerConfiguracao({...ENV, ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: `${DOMINIO.toLowerCase()}\\ec-usuarios`})}, async ({req}) =>
    igual((await req({...PAR, 'ms-aspnetcore-winauthtoken': '28'})).status, 200, 'no grupo de acesso (por nome): 200'));
  await comFront({tokens: t, config: lerConfiguracao({...ENV, ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: 'S-1-5-21-1-2-3-2001'})}, async ({req}) =>
    igual((await req({...PAR, 'ms-aspnetcore-winauthtoken': '28'})).status, 200, 'no grupo de acesso (por SID): 200'));
});

await teste('F4: aceito: cabeçalhos de identidade apagados e identidade só no registro em memória', () => comFront({tokens: {0x10: JOAO}}, async ({req, chamadas, registro}) => {
  const r = await req({...PAR, 'ms-aspnetcore-winauthtoken': '10', 'oai-authenticated-user-email': 'chefe@x', 'x-estoque-chapas-papel': 'administracao',
    [CABECALHO_REQUISICAO]: 'forjado', authorization: 'Negotiate abc', 'ms-aspnetcore-clientcert': 'x', 'user-agent': 'teste'});
  igual(r.status, 200, '200');
  const p = chamadas.proximo[0];
  igual(Object.keys(p.headers).filter(k => /^(ms-aspnetcore-|oai-|authorization$|x-estoque-chapas-(?!requisicao))/.test(k)), [], 'cabeçalhos de identidade removidos');
  ok(p.headers[CABECALHO_REQUISICAO] !== 'forjado' && p.headers[CABECALHO_REQUISICAO].length === 43, 'id da requisição gerado pelo servidor (256 bits)');
  igual(p.raw.filter((v, i) => i % 2 === 0 && /^(ms-aspnetcore-|oai-|authorization$)/i.test(v)), [], 'rawHeaders também limpos');
  igual(p.raw.filter((v, i) => i % 2 === 0 && v.toLowerCase() === CABECALHO_REQUISICAO).length, 1, 'um único x-estoque-chapas-requisicao');
  igual(p.headers['user-agent'], 'teste', 'demais cabeçalhos preservados');
  igual([p.identidade.login, p.identidade.sid, p.identidade.origem, p.identidade.papeis], [JOAO.login, JOAO.sid, 'iis-windows', ['acesso-total']], 'identidade do token');
  ok(Object.isFrozen(p.identidade), 'identidade imutável');
  await new Promise(r => setTimeout(r, 50));
  igual(registro.size, 0, 'registro limpo ao fim da requisição');
  igual(chamadas.fechar, [0x10], 'handle fechado uma vez');
}));

await teste('F5: aviso de desligamento do IIS (só com pareamento, POST /iisintegration)', () => comFront({}, async ({req, chamadas}) => {
  igual((await req({'ms-aspnetcore-event': 'shutdown'}, '/iisintegration', 'POST')).status, 400, 'sem pareamento: recusado');
  igual((await req({...PAR, 'ms-aspnetcore-event': 'shutdown'}, '/iisintegration', 'GET')).status, 401, 'GET: não é desligamento (segue como requisição sem token)');
  igual((await req({...PAR, 'ms-aspnetcore-event': 'shutdown'}, '/api/inventory', 'POST')).status, 401, 'outro caminho: não é desligamento');
  ok(!chamadas.desligar, 'não desligou');
  igual((await req({...PAR, 'ms-aspnetcore-event': 'shutdown'}, '/iisintegration', 'POST')).status, 202, 'POST /iisintegration com pareamento: 202');
  ok(chamadas.desligar, 'desligamento pedido');
}));

// ---------- lib/auth/usuario.ts
const usuario = await import('../lib/auth/usuario.ts');
const comEnv = async (env, fn) => {
  const antes = {ESTOQUE_CHAPAS_AUTH: process.env.ESTOQUE_CHAPAS_AUTH, ESTOQUE_CHAPAS_MODO: process.env.ESTOQUE_CHAPAS_MODO, ESTOQUE_CHAPAS_ORIGEM_PUBLICA: process.env.ESTOQUE_CHAPAS_ORIGEM_PUBLICA};
  for (const k of Object.keys(antes)) delete process.env[k];
  Object.assign(process.env, env);
  try { await fn(); } finally { for (const [k, v] of Object.entries(antes)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
const pedido = (headers = {}) => new Request('http://127.0.0.1:5123/api/inventory', {method: 'POST', headers});

await teste('U1: obterUsuario no modo IIS só aceita identidade do registro em memória', () => comEnv({ESTOQUE_CHAPAS_AUTH: 'iis-windows'}, async () => {
  delete globalThis[CHAVE_REGISTRO];
  igual(await usuario.obterUsuario(pedido({[CABECALHO_REQUISICAO]: 'x', 'oai-authenticated-user-id': 'a', 'oai-authenticated-user-email': 'a@b'})), null, 'sem o servidor IIS (sem registro): ninguém entra');
  const reg = new Map([['id-valido', {origem: 'iis-windows', id: 'S-1', login: 'EMP\\joao', nome: 'EMP\\joao', grupos: [], papeis: ['acesso-total']}]]);
  globalThis[CHAVE_REGISTRO] = reg;
  igual(await usuario.obterUsuario(pedido({'oai-authenticated-user-id': 'a', 'oai-authenticated-user-email': 'a@b'})), null, 'cabeçalhos oai-* ignorados');
  igual(await usuario.obterUsuario(pedido({[CABECALHO_REQUISICAO]: 'forjado'})), null, 'id forjado: null');
  igual((await usuario.obterUsuario(pedido({[CABECALHO_REQUISICAO]: 'id-valido'})))?.login, 'EMP\\joao', 'id válido: usuário do registro');
  delete globalThis[CHAVE_REGISTRO];
}));

await teste('U2: sem modo, ou com os dois modos ao mesmo tempo: ninguém entra', async () => {
  globalThis[CHAVE_REGISTRO] = new Map([['id', {papeis: ['acesso-total']}]]);
  await comEnv({}, async () => igual(await usuario.obterUsuario(pedido({[CABECALHO_REQUISICAO]: 'id'})), null, 'sem modo'));
  await comEnv({ESTOQUE_CHAPAS_AUTH: 'iis-windows', ESTOQUE_CHAPAS_MODO: 'teste-local'}, async () => igual(await usuario.obterUsuario(pedido({[CABECALHO_REQUISICAO]: 'id'})), null, 'dois modos'));
  delete globalThis[CHAVE_REGISTRO];
});

await teste('U3: papéis -> operações (estrutura; sem arquivo de papéis todos têm acesso-total)', () => {
  const u = papeis => ({papeis});
  const acoes = ['catalog_save', 'entry', 'reserve', 'cut', 'ship', 'acao_inexistente'];
  igual(acoes.map(a => usuario.podeExecutar(u(['acesso-total']), a)), [true, true, true, true, true, true], 'acesso-total: tudo (o serviço recusa ação inexistente)');
  igual(acoes.map(a => usuario.podeExecutar(u(['operacao']), a)), [false, true, true, true, true, false], 'operacao');
  igual(acoes.map(a => usuario.podeExecutar(u(['cadastro']), a)), [true, false, false, false, false, false], 'cadastro');
  igual(acoes.map(a => usuario.podeExecutar(u(['leitura']), a)), [false, false, false, false, false, false], 'leitura');
  igual(acoes.map(a => usuario.podeExecutar(u(['administracao']), a)), [true, true, true, true, true, true], 'administracao');
  igual([usuario.podeLer(u(['leitura'])), usuario.podeLer(u([]))], [true, false], 'leitura exige algum papel');
});

await teste('U4: CSRF — Origin obrigatório e exato, Sec-Fetch-Site e corpo JSON, em todos os modos', async () => {
  const IIS = 'https://estoquechapas.teste.invalid';
  await comEnv({ESTOQUE_CHAPAS_AUTH: 'iis-windows', ESTOQUE_CHAPAS_ORIGEM_PUBLICA: IIS}, async () => {
    const casos = [[undefined, false], [IIS, true], ['https://EstoqueChapas.teste.invalid', true], ['http://estoquechapas.teste.invalid', false],
      ['https://estoquechapas.teste.invalid:8443', false], ['https://evil.invalid', false], ['null', false]];
    for (const [o, esperado] of casos) igual(usuario.origemValida(pedido(o ? {origin: o} : {})), esperado, 'IIS, Origin ' + o);
    for (const [s, esperado] of [['same-origin', true], ['same-site', false], ['cross-site', false], ['none', false]])
      igual(usuario.origemValida(pedido({origin: IIS, 'sec-fetch-site': s})), esperado, 'IIS, Sec-Fetch-Site ' + s);
  });
  await comEnv({ESTOQUE_CHAPAS_MODO: 'teste-local'}, async () => {
    const local = h => new Request('http://127.0.0.1:3000/api/inventory', {method: 'POST', headers: {host: '127.0.0.1:3000', ...h}});
    igual(usuario.origemValida(local({})), false, 'teste local sem Origin: agora recusado');
    igual(usuario.origemValida(local({origin: 'http://127.0.0.1:3000'})), true, 'teste local, mesmo host');
    igual(usuario.origemValida(local({origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'cross-site'})), false, 'teste local, Sec-Fetch-Site cross-site');
    igual(usuario.origemValida(local({origin: 'http://evil.example'})), false, 'teste local, outro host');
  });
  const ct = v => usuario.corpoJson(new Request('http://x.invalid/', {method: 'POST', headers: v ? {'content-type': v} : {}, body: '{}'}));
  igual(['application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON'].map(ct), [true, true, true], 'JSON aceito');
  igual(['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', undefined].map(ct), [false, false, false, false, false],
    'tipos que um formulário de outro site consegue enviar: recusados');
});

await teste('U5: resumo da sessão para a tela reflete as permissões do servidor', () => {
  const base = {origem: 'iis-windows', id: 'S-1', login: 'EMP\\joao', nome: 'EMP\\joao', grupos: []};
  igual(usuario.resumoSessao({...base, papeis: ['acesso-total']}).permissoes, {consultar: true, operar: true, cadastrar: true}, 'acesso-total');
  igual(usuario.resumoSessao({...base, papeis: ['operacao']}).permissoes, {consultar: true, operar: true, cadastrar: false}, 'operacao');
  igual(usuario.resumoSessao({...base, papeis: []}).permissoes, {consultar: false, operar: false, cadastrar: false}, 'sem papel');
  ok(!('grupos' in usuario.resumoSessao({...base, papeis: []})) && !('id' in usuario.resumoSessao({...base, papeis: []})), 'não expõe SID nem grupos à tela');
});

await teste('K1: os dois cenários (domínio e contas locais) com o mesmo código', async () => {
  const {procurarConta} = await import('../lib/auth/windows-token.mjs');
  const {descreverCenario} = await import('../lib/auth/front-iis.mjs');
  const pc = process.env.COMPUTERNAME;
  igual(procurarConta(pc)?.tipo, 3, `o nome do computador (${pc}) é reconhecido como "domínio" das contas locais`);
  const h = tokenProprio(); let usuarios; try { usuarios = lerToken(h).grupos.find(g => g.sid === 'S-1-5-32-545').nome; } finally { fechar(h); }
  igual([procurarConta(usuarios)?.sid, procurarConta(usuarios)?.tipo], ['S-1-5-32-545', 4], `grupo local por nome (${usuarios}) -> SID e tipo "grupo local"`);
  igual(procurarConta(whoLogin)?.sid, whoSid, 'a própria conta por nome -> mesmo SID do whoami');
  igual([procurarConta('EC-NAO-EXISTE-' + Date.now()), procurarConta(`${pc}\\EstoqueChapas-Grupo-Inexistente`)], [null, null], 'nomes inexistentes: null');
  const cfg = o => lerConfiguracao({...ENV, ...o});
  igual(descreverCenario(cfg({ESTOQUE_CHAPAS_AD_DOMINIOS: 'EMPRESA'}), pc).cenario, 'dominio', 'domínio');
  igual(descreverCenario(cfg({ESTOQUE_CHAPAS_AD_DOMINIOS: pc}), pc), {cenario: 'contas-locais', avisos: []}, 'contas locais com HTTPS: sem avisos');
  ok(/NTLM/.test(descreverCenario(cfg({ESTOQUE_CHAPAS_AD_DOMINIOS: pc, ESTOQUE_CHAPAS_ORIGEM_PUBLICA: 'http://srv.invalid'}), pc).avisos[0]), 'contas locais sem HTTPS: aviso de senha exposta');
  igual(descreverCenario(cfg({ESTOQUE_CHAPAS_AD_DOMINIOS: `EMPRESA,${pc}`}), pc).cenario, 'misto', 'transição: misto (com aviso)');
});

await teste('K2: conferência do web.config (scripts/iis/conferir-configuracao.mjs) nos dois cenários', async () => {
  const h = tokenProprio(); let usuarios; try { usuarios = lerToken(h).grupos.find(g => g.sid === 'S-1-5-32-545').nome; } finally { fechar(h); }
  const modelo = (await import('node:fs')).readFileSync(path.join(SAIDA, '..', '..', '..', 'deploy', 'iis', 'web.config'), 'utf8');
  const pasta = path.join(SAIDA, 'conferir'); mkdirSync(pasta, {recursive: true});
  const roda = (nome, troca) => {
    const arq = path.join(pasta, nome + '.web.config');
    writeFileSync(arq, Object.entries(troca).reduce((t, [k, v]) => t.replace(new RegExp(`(name="${k}" value=")[^"]*"`), `$1${v.replace(/&/g, '&amp;').replace(/\$/g, '$$$$')}"`), modelo));
    try { return {codigo: 0, saida: execFileSync(process.execPath, ['scripts/iis/conferir-configuracao.mjs', '--web-config', arq, '--raiz', pasta], {encoding: 'utf8'})}; }
    catch (e) { return {codigo: e.status, saida: String(e.stdout)}; }
  };
  const local = roda('local', {ESTOQUE_CHAPAS_AD_DOMINIOS: process.env.COMPUTERNAME, ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: usuarios, ESTOQUE_CHAPAS_ORIGEM_PUBLICA: 'https://estoquechapas.teste.invalid'});
  ok(local.codigo === 0 && /contas LOCAIS/.test(local.saida) && /0 erro\(s\)/.test(local.saida), 'contas locais deste PC: aprovado', local.saida);
  const dom = roda('dominio', {ESTOQUE_CHAPAS_AD_DOMINIOS: 'EMPRESA', ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: 'EMPRESA\\EstoqueChapas-Usuarios'});
  ok(dom.codigo === 1 && /DOMÍNIO/.test(dom.saida) && /"empresa" não é um domínio conhecido/.test(dom.saida) && /não existe/.test(dom.saida), 'domínio que este PC não conhece: erros claros', dom.saida);
  const semGrupo = roda('sem-grupo', {ESTOQUE_CHAPAS_AD_DOMINIOS: process.env.COMPUTERNAME, ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: `${process.env.COMPUTERNAME}\\EstoqueChapas-Usuarios-Inexistente`});
  ok(semGrupo.codigo === 1 && /não existe \(crie o grupo/.test(semGrupo.saida), 'grupo local ainda não criado: erro', semGrupo.saida);
  const http = roda('http', {ESTOQUE_CHAPAS_AD_DOMINIOS: process.env.COMPUTERNAME, ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: usuarios, ESTOQUE_CHAPAS_ORIGEM_PUBLICA: 'http://estoquechapas.teste.invalid'});
  ok(http.codigo === 0 && /AVISO .*NTLM/.test(http.saida), 'contas locais sem HTTPS: aviso', http.saida);
});

const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nAutenticação IIS (unidade): ${res.length - f.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações.`);
process.exitCode = f.length ? 1 : 0;
