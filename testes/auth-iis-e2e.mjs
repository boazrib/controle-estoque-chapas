// E2E da autenticação IIS/Windows com o app REAL (build de produção + scripts\iis\servidor.mjs) e PostgreSQL.
// O "IIS" é simulado fazendo exatamente o que o ASP.NET Core Module faz: inicia o servidor com
// ASPNETCORE_PORT/ASPNETCORE_TOKEN, duplica o token do Windows do usuário PARA DENTRO do processo do
// servidor e envia o número do handle em MS-ASPNETCORE-WINAUTHTOKEN. O usuário é a própria sessão de quem
// roda o teste (sem senha, sem conta corporativa, nada alterado no Windows).
// GRAVA no banco: só aceita DATABASE_URL do banco descartável estoque_chapas_e2e_teste.
// Pré-requisitos: "npm run build:local", PostgreSQL .pg-dev ligado, scripts\pg-dev\preparar-e2e.ps1 executado e
//   . scripts\pg-dev\env.ps1 -papel estoque_chapas_teste_app -banco estoque_chapas_e2e_teste
// Uso: npm run test:auth-iis-e2e
import {spawn, execFileSync} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {RAIZ, SAIDA, invariantes, ok, igual, teste, resultadosDosTestes} from './apoio.mjs';
import {lerToken} from '../lib/auth/windows-token.mjs';
import {abrirProcesso, abertoEm, aindaETokenEm, contarHandles, duplicarPara, eventoProprio, fechar, fecharEm, hex, tokenProprio} from './apoio-windows.mjs';

const URL_BD = process.env.DATABASE_URL ?? '';
if (!/\/estoque_chapas_e2e_teste(\?|$)/.test(URL_BD)) throw Error('Recusado: DATABASE_URL precisa apontar para o banco descartável estoque_chapas_e2e_teste.');
if (!existsSync(path.join(RAIZ, '.next', 'BUILD_ID'))) throw Error('Rode "npm run build:local" antes.');
const [WHO_LOGIN, WHO_SID] = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {encoding: 'utf8'}).trim().split(',').map(s => s.replace(/"/g, ''));
const DOMINIO = WHO_LOGIN.split('\\')[0], ORIGEM = 'https://estoquechapas.teste.invalid';
// Servidor de produção (o que o IIS inicia) e a variante de teste, que só aceita também a conta do próprio
// processo (aqui o "usuário" e o servidor são a mesma sessão do Windows; ver testes\servidor-iis-teste.mjs).
const SERVIDOR = path.join(RAIZ, 'scripts', 'iis', 'servidor.mjs'), SERVIDOR_TESTE = path.join(RAIZ, 'testes', 'servidor-iis-teste.mjs');
const bd = new pg.Pool({connectionString: URL_BD, max: 2});
mkdirSync(SAIDA, {recursive: true});

const portaLivre = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function iniciar(env = {}, {script = SERVIDOR_TESTE, args = [], esperar = /"evento":"servidor_iniciado"/} = {}) {
  const porta = await portaLivre(), token = randomBytes(32).toString('hex');
  const proc = spawn(process.execPath, [script, ...args.map(a => a.replace('{porta}', porta))], {cwd: RAIZ, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: {
    ...process.env, ESTOQUE_CHAPAS_AUTH: 'iis-windows', ESTOQUE_CHAPAS_MODO: '', ASPNETCORE_PORT: String(porta), ASPNETCORE_TOKEN: token,
    ESTOQUE_CHAPAS_AD_DOMINIOS: DOMINIO, ESTOQUE_CHAPAS_ORIGEM_PUBLICA: ORIGEM, ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: 'S-1-5-32-545', // grupo local "Usuários"
    ESTOQUE_CHAPAS_DB: 'postgres', DATABASE_URL: URL_BD, ...env}});
  let saida = '';
  proc.stdout.on('data', d => { saida += d; }); proc.stderr.on('data', d => { saida += d; });
  const fim = new Promise(r => proc.once('exit', c => r(c)));
  const pronto = await Promise.race([fim.then(c => ({saiu: c})), (async () => { for (let t = 0; t < 600; t++) { if (esperar.test(saida)) return {ok: true}; await new Promise(r => setTimeout(r, 100)); } return {tempo: true}; })()]);
  const srv = {proc, pid: proc.pid, porta, token, base: `http://127.0.0.1:${porta}`, saida: () => saida, fim, pronto};
  if (pronto.ok) srv.hproc = abrirProcesso(proc.pid);
  srv.parar = async () => { if (srv.hproc) { fechar(srv.hproc); srv.hproc = 0; } if (proc.exitCode === null) { proc.kill(); await fim; } };
  return srv;
}
// Requisição como o ASP.NET Core Module a faria (pareamento + token do Windows duplicado no servidor).
async function viaIis(srv, caminho = '/api/inventory', {metodo = 'GET', corpo, origem, pareamento = srv.token, handle, cabecalhos = {}} = {}) {
  let remoto = handle;
  if (remoto === undefined) { const meu = tokenProprio(); try { remoto = duplicarPara(srv.hproc, meu); } finally { fechar(meu); } }
  const h = {...cabecalhos};
  if (pareamento !== null) h['ms-aspnetcore-token'] = pareamento;
  if (remoto !== null) h['ms-aspnetcore-winauthtoken'] = typeof remoto === 'number' ? hex(remoto) : remoto;
  if (origem) h.origin = origem;
  if (corpo) h['content-type'] = 'application/json';
  const r = await fetch(srv.base + caminho, {method: metodo, headers: h, body: corpo ? JSON.stringify(corpo) : undefined, redirect: 'manual'});
  const texto = await r.text();
  let json = null; try { json = JSON.parse(texto); } catch {}
  return {status: r.status, corpo: json, texto, remoto};
}
const evento = async op => (await bd.query('SELECT actor, type FROM events WHERE operation_id = $1', [op])).rows;
const totalEventos = async () => Number((await bd.query('SELECT count(*) AS n FROM events')).rows[0].n);
const meuToken = (proc, h) => aindaETokenEm(proc, h, lerToken, WHO_SID);
const mesmoLogin = a => String(a).toLowerCase() === WHO_LOGIN.toLowerCase();
let cat;
const entrada = nf => ({...cat, nf, nfItem: '1', report: 'AUTH-IIS', arrived: '2026-10-25', location: 'A-14', destination: 'store', quantity: 2, width: 300, height: 200, points: []});

// ---------- recusa de subida
await teste('S1: o servidor se recusa a subir com configuração insegura ou fora do IIS', async () => {
  if (existsSync(path.join(RAIZ, '.env.local'))) {
    const s = await iniciar({ESTOQUE_CHAPAS_MODO: undefined}, {script: SERVIDOR});
    ok(s.pronto.saiu === 1 && /ESTOQUE_CHAPAS_MODO/.test(s.saida()), '.env.local de teste na pasta (ESTOQUE_CHAPAS_MODO): recusado', s.saida().slice(-400));
  }
  const t = await iniciar({DATABASE_URL: URL_BD.replace('estoque_chapas_e2e_teste', 'estoque_chapas')});
  ok(t.pronto.saiu === 1 && /recusado fora do banco/.test(t.saida()), 'variante de teste recusa banco que não é o descartável', t.saida().slice(-300));
  for (const [nome, env, re] of [['sem ASPNETCORE_TOKEN', {ASPNETCORE_TOKEN: undefined}, /ASPNETCORE_TOKEN/], ['sem ASPNETCORE_PORT', {ASPNETCORE_PORT: ''}, /ASPNETCORE_PORT/],
    ['sem domínio', {ESTOQUE_CHAPAS_AD_DOMINIOS: undefined}, /ESTOQUE_CHAPAS_AD_DOMINIOS/], ['sem origem pública', {ESTOQUE_CHAPAS_ORIGEM_PUBLICA: undefined}, /ESTOQUE_CHAPAS_ORIGEM_PUBLICA/],
    ['sem grupo de acesso', {ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: undefined}, /ESTOQUE_CHAPAS_AD_GRUPO_ACESSO vazio/]]) {
    const s = await iniciar(env, {script: SERVIDOR});
    ok(s.pronto.saiu === 1 && re.test(s.saida()), 'recusado: ' + nome, s.saida().slice(-400));
  }
});

await teste('S3: servidor de PRODUÇÃO recusa o token da conta que roda o próprio servidor (pool do IIS)', async () => {
  const s = await iniciar({}, {script: SERVIDOR});
  try {
    ok(s.pronto.ok, 'servidor de produção subiu', s.saida().slice(-300));
    const r = await viaIis(s);
    igual(r.status, 403, 'token da própria conta: 403');
    ok(/"motivo":"conta_nao_permitida"/.test(s.saida()), 'motivo registrado no log');
    ok(!meuToken(s.hproc, r.remoto), 'handle fechado');
    ok(!/ATENÇÃO: servidor de TESTE/.test(s.saida()), 'é o servidor de produção');
  } finally { await s.parar(); }
});

const srv = await iniciar();
if (!srv.pronto.ok) { console.log(srv.saida()); throw Error('servidor não subiu'); }
try {
  await teste('S2: escuta só em 127.0.0.1 (inacessível pelo IP da rede)', async () => {
    ok(/"endereco":"127.0.0.1"/.test(srv.saida()), 'log de início com 127.0.0.1');
    if (DOMINIO.toUpperCase() === String(process.env.COMPUTERNAME).toUpperCase())
      ok(/"cenario":"contas-locais"/.test(srv.saida()) && /"avisos":\[\]/.test(srv.saida()), 'log de início identifica o cenário de contas locais (HTTPS, sem avisos)', srv.saida().slice(0, 400));
    const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
    for (const ip of ips) {
      const r = await new Promise(res => { const c = net.connect({host: ip, port: srv.porta}); c.setTimeout(1500); c.once('connect', () => { c.destroy(); res('conectou'); }); c.once('error', e => res(e.code)); c.once('timeout', () => { c.destroy(); res('tempo'); }); });
      ok(r !== 'conectou', `porta fechada no IP ${ip}`, r);
    }
    ok(true, `IPs da rede testados: ${ips.length}`);
  });

  await teste('A1: leitura pelo "IIS" com o token real do Windows: 200 e handle fechado pelo servidor', async () => {
    const r = await viaIis(srv);
    igual(r.status, 200, 'GET 200');
    ok(Array.isArray(r.corpo?.lots) && r.corpo.lots.length > 0, 'estoque lido do PostgreSQL');
    cat = {clientId: 'CLIENT_EMPRESA', materialId: 'MAT_CARBON', alloyId: r.corpo.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id, thicknessId: r.corpo.thicknesses.find(t => t.active).id};
    igual(invariantes(r.corpo), [], 'invariantes');
    ok(!meuToken(srv.hproc, r.remoto), 'handle do token fechado no servidor depois da requisição');
    if (DOMINIO.toUpperCase() === String(process.env.COMPUTERNAME).toUpperCase())
      console.log(`       cenário SEM domínio: conta local do computador (${DOMINIO}\\…), autenticada pelo Windows deste PC`);
  });

  await teste('A2: gravações registram o usuário do Windows (DOMINIO\\usuario) em cada movimentação', async () => {
    const op1 = 'auth-iis-' + randomUUID();
    const e = await viaIis(srv, '/api/inventory', {metodo: 'POST', origem: ORIGEM, corpo: {...entrada('AUTH-IIS-' + Date.now()), action: 'entry', operationId: op1}});
    igual(e.status, 200, 'entrada 200');
    const op2 = 'auth-iis-' + randomUUID();
    igual((await viaIis(srv, '/api/inventory', {metodo: 'POST', origem: ORIGEM, corpo: {action: 'reserve', operationId: op2, itemId: e.corpo.itemId, quantity: 1, plan: 'AUTH-IIS-P', destination: 'store'}})).status, 200, 'reserva 200');
    const s = (await viaIis(srv)).corpo, R = s.reservations.find(x => x.item_id === e.corpo.itemId && x.plan === 'AUTH-IIS-P');
    const op3 = 'auth-iis-' + randomUUID();
    igual((await viaIis(srv, '/api/inventory', {metodo: 'POST', origem: ORIGEM, corpo: {action: 'cancel_reservation', operationId: op3, reservationId: R.id}})).status, 200, 'cancelamento 200');
    for (const op of [op1, op2]) { const ev = await evento(op); ok(ev.length === 1 && mesmoLogin(ev[0].actor), `actor da operação ${op.slice(0, 18)}… = ${WHO_LOGIN}`, ev); }
    const ev3 = (await bd.query("SELECT actor FROM events WHERE operation_id = $1 OR operation_id = 'cancel:' || $2", [op3, R.id])).rows;
    ok(ev3.length === 1 && mesmoLogin(ev3[0].actor), 'actor do cancelamento', ev3);
    ok(!/[@]/.test((await evento(op1))[0].actor), 'actor não é mais o e-mail fixo de teste');
  });

  await teste('A3: POST sem Origin, com http ou de outro site: 403 e nada gravado (CSRF)', async () => {
    const antes = await totalEventos();
    for (const origem of [undefined, 'http://estoquechapas.teste.invalid', 'https://evil.invalid', 'null']) {
      const r = await viaIis(srv, '/api/inventory', {metodo: 'POST', origem, corpo: {...entrada('AUTH-CSRF'), action: 'entry', operationId: 'csrf-' + randomUUID()}});
      igual(r.status, 403, 'recusado: Origin ' + origem);
    }
    for (const site of ['cross-site', 'same-site']) {
      const r = await viaIis(srv, '/api/inventory', {metodo: 'POST', origem: ORIGEM, cabecalhos: {'sec-fetch-site': site}, corpo: {...entrada('AUTH-CSRF'), action: 'entry', operationId: 'csrf-' + randomUUID()}});
      igual(r.status, 403, 'recusado: Sec-Fetch-Site ' + site);
    }
    // Formulário HTML de outro site (envia sem CORS só text/plain, urlencoded ou multipart), mesmo com Origin certo.
    for (const tipo of ['text/plain', 'application/x-www-form-urlencoded']) {
      const r = await fetch(srv.base + '/api/inventory', {method: 'POST', body: JSON.stringify({...entrada('AUTH-CSRF'), action: 'entry', operationId: 'csrf-' + randomUUID()}),
        headers: {'ms-aspnetcore-token': srv.token, 'ms-aspnetcore-winauthtoken': hex((() => { const m = tokenProprio(); try { return duplicarPara(srv.hproc, m); } finally { fechar(m); } })()), origin: ORIGEM, 'content-type': tipo}});
      igual(r.status, 415, 'recusado: Content-Type ' + tipo);
    }
    igual(await totalEventos(), antes, 'nenhum evento novo');
    const ok1 = await viaIis(srv, '/api/inventory', {metodo: 'POST', origem: ORIGEM, cabecalhos: {'sec-fetch-site': 'same-origin'}, corpo: {...entrada('AUTH-CSRF-OK-' + Date.now()), action: 'entry', operationId: 'csrf-ok-' + randomUUID()}});
    igual(ok1.status, 200, 'mesma origem, JSON, Sec-Fetch-Site same-origin: aceito');
  });

  await teste('A4: /api/sessao mostra o usuário do Windows e as permissões calculadas no servidor', async () => {
    const r = await viaIis(srv, '/api/sessao');
    igual(r.status, 200, '200');
    ok(mesmoLogin(r.corpo.login) && r.corpo.origem === 'iis-windows', 'login do Windows', r.corpo);
    igual(r.corpo.permissoes, {consultar: true, operar: true, cadastrar: true}, 'sem arquivo de papéis: tudo (regra atual)');
    ok(!JSON.stringify(r.corpo).includes(WHO_SID), 'SID não exposto');
    igual((await viaIis(srv, '/api/sessao', {handle: null})).status, 401, 'sem token do Windows: 401');
    const t = await fetch(srv.base + '/api/sessao', {headers: {'oai-authenticated-user-id': 'a', 'oai-authenticated-user-email': 'a@b'}});
    igual(t.status, 400, 'direto no Node com identidade forjada: 400');
  });

  await teste('B1: acesso direto à porta do Node (sem pareamento), com identidade forjada: 400 e handle intocado', async () => {
    const forjados = {'oai-authenticated-user-id': 'chefe', 'oai-authenticated-user-email': 'chefe@empresa', 'x-estoque-chapas-requisicao': 'forjado', 'x-forwarded-user': 'EMPRESA\\chefe', 'remote_user': 'EMPRESA\\chefe'};
    for (const pareamento of [null, 'errado', srv.token.slice(0, -1), srv.token + 'x']) {
      const r = await viaIis(srv, '/api/inventory', {pareamento, cabecalhos: forjados});
      igual(r.status, 400, 'recusado: pareamento ' + (pareamento === null ? 'ausente' : 'inválido'));
      ok(meuToken(srv.hproc, r.remoto), 'handle não foi usado nem fechado pelo servidor (ainda é o token)');
      fecharEm(srv.hproc, r.remoto);
    }
    const sem = await fetch(srv.base + '/', {headers: forjados});
    igual(sem.status, 400, 'página inicial também protegida');
    ok(/"motivo":"pareamento"/.test(srv.saida()), 'recusa registrada no log');
  });

  await teste('B2: pareamento correto, mas sem token do Windows ou com handle inválido: 401', async () => {
    const forjados = {'oai-authenticated-user-id': 'chefe', 'oai-authenticated-user-email': 'chefe@empresa', 'x-estoque-chapas-requisicao': 'forjado'};
    igual((await viaIis(srv, '/api/inventory', {handle: null, cabecalhos: forjados})).status, 401, 'sem token: 401 (cabeçalhos forjados ignorados)');
    igual((await viaIis(srv, '/', {handle: null})).status, 401, 'página sem token: 401');
    for (const h of ['fffffffffffffffc', 'ffffffff', '7ffffff0', 'zz', '1a4, 1a8']) igual((await viaIis(srv, '/api/inventory', {handle: h})).status, 401, 'handle inválido: ' + h);
    const ev = eventoProprio(); let remoto; try { remoto = duplicarPara(srv.hproc, ev); } finally { fechar(ev); }
    igual((await viaIis(srv, '/api/inventory', {handle: remoto})).status, 401, 'handle que não é token (evento): 401');
    ok(!abertoEm(srv.hproc, remoto), 'esse handle também foi fechado');
    igual((await viaIis(srv)).status, 200, 'servidor continua respondendo');
  });

  await teste('B3: 300 requisições (API, página, arquivos e 404, 20 em paralelo): nenhum handle vazado', async () => {
    for (let i = 0; i < 10; i++) await viaIis(srv, i % 2 ? '/' : '/api/inventory'); // aquece caches do Next
    const antes = contarHandles(srv.hproc), caminhos = ['/api/inventory', '/', '/favicon.ico', '/nao-existe', '/_next/static/nao-existe.js'];
    const amostra = [];
    for (let lote = 0; lote < 15; lote++) {
      const rs = await Promise.all(Array.from({length: 20}, (_, k) => viaIis(srv, caminhos[(lote * 20 + k) % caminhos.length])));
      ok(rs.every(r => r.status < 500 && r.status !== 400 && r.status !== 401), `lote ${lote}: sem erro de autenticação ou servidor`, rs.map(r => r.status));
      amostra.push(rs[0].remoto, rs[19].remoto);
    }
    await new Promise(r => setTimeout(r, 500));
    const depois = contarHandles(srv.hproc);
    ok(depois - antes < 40, `handles do processo estáveis (antes ${antes}, depois ${depois})`);
    console.log(`       handles do processo do servidor: antes ${antes}, depois de 300 requisições ${depois}`);
  });
} finally { await srv.parar(); }

await teste('P1: domínio não autorizado: 403 em tudo (e handle fechado)', async () => {
  const s = await iniciar({ESTOQUE_CHAPAS_AD_DOMINIOS: 'OUTRODOMINIO'});
  try {
    ok(s.pronto.ok, 'subiu');
    const r = await viaIis(s);
    igual(r.status, 403, 'GET 403');
    ok(!meuToken(s.hproc, r.remoto), 'handle fechado');
    igual((await viaIis(s, '/')).status, 403, 'página 403');
  } finally { await s.parar(); }
});

await teste('P2: grupo de acesso do AD (ESTOQUE_CHAPAS_AD_GRUPO_ACESSO)', async () => {
  // Nome do grupo local "Usuários" como o Windows deste PC o chama (o nome muda com o idioma; o SID não).
  const meu = tokenProprio(); let nomeUsuarios; try { nomeUsuarios = lerToken(meu).grupos.find(g => g.sid === 'S-1-5-32-545')?.nome; } finally { fechar(meu); }
  ok(nomeUsuarios, 'grupo local Usuários encontrado no token', nomeUsuarios);
  for (const [grupo, esperado] of [['S-1-5-11', 200], [nomeUsuarios, 200], [nomeUsuarios.toUpperCase(), 200], [`${DOMINIO}\\EstoqueChapas-Usuarios-Inexistente`, 403], ['S-1-5-21-0-0-0-999999', 403]]) {
    const s = await iniciar({ESTOQUE_CHAPAS_AD_GRUPO_ACESSO: grupo});
    try { igual((await viaIis(s)).status, esperado, `grupo ${grupo}: ${esperado}`); } finally { await s.parar(); }
  }
});

await teste('P3: papéis por grupo (ESTOQUE_CHAPAS_AD_PAPEIS): operação sim, cadastro não', async () => {
  const arq = path.join(SAIDA, 'papeis-e2e.json');
  writeFileSync(arq, JSON.stringify({versao: 1, papeis: {operacao: ['S-1-5-11'], cadastro: ['S-1-5-21-0-0-0-999999']}}));
  const s = await iniciar({ESTOQUE_CHAPAS_AD_PAPEIS: arq});
  try {
    ok(/"papeisConfigurados":true/.test(s.saida()), 'papéis ativos no log');
    igual((await viaIis(s)).status, 200, 'leitura com papel operacao: 200');
    igual((await viaIis(s, '/api/sessao')).corpo?.permissoes, {consultar: true, operar: true, cadastrar: false}, '/api/sessao reflete o papel');
    const op = 'auth-papel-' + randomUUID();
    igual((await viaIis(s, '/api/inventory', {metodo: 'POST', origem: ORIGEM, corpo: {...entrada('AUTH-PAPEL-' + Date.now()), action: 'entry', operationId: op}})).status, 200, 'entrada (operacao): 200');
    ok(mesmoLogin((await evento(op))[0]?.actor), 'actor gravado');
    const c = await viaIis(s, '/api/inventory', {metodo: 'POST', origem: ORIGEM, corpo: {action: 'catalog_save', operationId: 'auth-cad-' + randomUUID(), kind: 'client', name: 'NAO-DEVE-GRAVAR'}});
    igual(c.status, 403, 'cadastro sem papel cadastro: 403');
    igual(Number((await bd.query("SELECT count(*) AS n FROM catalog_clients WHERE name = 'NAO-DEVE-GRAVAR'")).rows[0].n), 0, 'nada gravado');
  } finally { await s.parar(); }
  writeFileSync(arq, JSON.stringify({versao: 1, papeis: {leitura: ['S-1-5-21-0-0-0-999999']}}));
  const s2 = await iniciar({ESTOQUE_CHAPAS_AD_PAPEIS: arq});
  try { igual((await viaIis(s2)).status, 403, 'sem nenhum papel: leitura 403'); } finally { await s2.parar(); }
});

await teste('P4: "next start" direto (sem o servidor do IIS) no modo iis-windows: ninguém entra, nem forjando', async () => {
  const s = await iniciar({}, {script: path.join(RAIZ, 'node_modules', 'next', 'dist', 'bin', 'next'), args: ['start', '-H', '127.0.0.1', '-p', '{porta}'], esperar: /Ready|started server|Local:/i});
  try {
    ok(s.pronto.ok, 'next start subiu', s.saida().slice(-300));
    const r = await fetch(s.base + '/api/inventory', {headers: {'x-estoque-chapas-requisicao': 'forjado', 'oai-authenticated-user-id': 'a', 'oai-authenticated-user-email': 'a@b', 'ms-aspnetcore-token': s.token}});
    igual(r.status, 401, 'GET 401');
  } finally { await s.parar(); }
});

await teste('P5: aviso de desligamento do IIS encerra o servidor de forma limpa', async () => {
  const s = await iniciar();
  try {
    igual((await viaIis(s, '/iisintegration', {metodo: 'POST', handle: null, cabecalhos: {'ms-aspnetcore-event': 'shutdown'}, pareamento: 'errado'})).status, 400, 'sem pareamento: ignorado');
    igual((await viaIis(s, '/iisintegration', {metodo: 'POST', handle: null, cabecalhos: {'ms-aspnetcore-event': 'shutdown'}})).status, 202, 'com pareamento: 202');
    const codigo = await Promise.race([s.fim, new Promise(r => setTimeout(() => r('tempo'), 15000))]);
    igual(codigo, 0, 'processo terminou com código 0');
  } finally { await s.parar(); }
});

await bd.end();
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nAutenticação IIS (E2E com app real e PostgreSQL): ${res.length - f.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações. Usuário do teste: sessão local (${WHO_SID.slice(0, 12)}…).`);
process.exitCode = f.length ? 1 : 0;
