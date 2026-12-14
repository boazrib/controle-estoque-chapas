// Teste com NAVEGADOR REAL (Microsoft Edge sem janela, perfil temporário próprio, controlado pelo protocolo
// DevTools): a tela do app grava normalmente, e páginas de OUTRAS origens não conseguem gravar (CSRF), nem por
// fetch, nem por formulário que se envia sozinho. O navegador é quem coloca Origin e Sec-Fetch-Site.
// Pré-requisitos: app em 127.0.0.1:3000 (npm run start:local, ESTOQUE_CHAPAS_DB=postgres) e
//   . scripts\pg-dev\env.ps1 -papel estoque_chapas_teste_app -banco estoque_chapas_e2e_teste
// Uso: node --import ./testes/resolver-ts.mjs testes/navegador-csrf.mjs
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
import {SAIDA, ok, igual, teste, resultadosDosTestes} from './apoio.mjs';

const URL_BD = process.env.DATABASE_URL ?? '';
if (!/\/estoque_chapas_e2e_teste(\?|$)/.test(URL_BD)) throw Error('Recusado: DATABASE_URL precisa apontar para o banco descartável estoque_chapas_e2e_teste.');
const APP = 'http://127.0.0.1:3000', EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const bd = new pg.Pool({connectionString: URL_BD, max: 2});
const existe = async op => (await bd.query('SELECT actor FROM events WHERE operation_id = $1', [op])).rows;
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// ---------- navegador
const portaCdp = await portaLivre(), perfil = path.join(SAIDA, 'edge-perfil-' + Date.now());
mkdirSync(perfil, {recursive: true});
const edge = spawn(EDGE, ['--headless=new', '--window-size=1366,900', `--remote-debugging-port=${portaCdp}`, `--user-data-dir=${perfil}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-sync', '--disable-background-networking', 'about:blank'], {stdio: 'ignore'});
let versao;
for (let t = 0; t < 100 && !versao; t++) { await espera(150); versao = await fetch(`http://127.0.0.1:${portaCdp}/json/version`).then(r => r.json(), () => null); }
if (!versao) throw Error('Edge não abriu o protocolo DevTools.');
const alvo = await (await fetch(`http://127.0.0.1:${portaCdp}/json/new?about:blank`, {method: 'PUT'})).json();
const ws = new WebSocket(alvo.webSocketDebuggerUrl);
await new Promise((r, e) => { ws.onopen = r; ws.onerror = e; });
let seq = 0; const pend = new Map(), eventos = [];
ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } else if (d.method) eventos.push(d); };
const cdp = (method, params = {}) => new Promise((r, e) => { const id = ++seq; pend.set(id, d => d.error ? e(Error(method + ': ' + d.error.message)) : r(d.result)); ws.send(JSON.stringify({id, method, params})); });
await cdp('Page.enable'); await cdp('Runtime.enable');
async function abrir(url) {
  eventos.length = 0; await cdp('Page.navigate', {url});
  for (let t = 0; t < 200; t++) { if (eventos.some(e => e.method === 'Page.loadEventFired')) return; await espera(50); }
  throw Error('página não carregou: ' + url);
}
const avaliar = async expr => { const r = await cdp('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true}); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };

// ---------- página "maliciosa" em outra origem (mesmo IP, outra porta = mesmo site, outra origem)
const portaMal = await portaLivre();
const pagina = op => `<!doctype html><meta charset="utf-8"><title>outra origem</title>
<form id="f" method="POST" action="${APP}/api/inventory" enctype="text/plain"><input type="hidden" name='{"action":"catalog_save","entity":"client","owner":"company","name":"CSRF-${op}","operationId":"${op}","x":"' value='"}'></form>
<script>document.getElementById('f').submit()</script>`;
const mal = http.createServer((req, res) => { const op = new URL(req.url, 'http://x').searchParams.get('op') ?? 'x'; res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}); res.end(pagina(op)); });
await new Promise(r => mal.listen(portaMal, '127.0.0.1', r));
const entrada = op => JSON.stringify({action: 'catalog_save', entity: 'client', name: 'NAV-' + op.slice(-12), owner: 'company', operationId: op});

try {
  await teste('N1: a tela abre no navegador e mostra o usuário identificado pelo servidor', async () => {
    await abrir(APP + '/');
    let u = '';
    for (let t = 0; t < 100 && !u; t++) { u = await avaliar(`document.querySelector('[data-usuario]')?.dataset.usuario || ''`); if (!u) await espera(100); }
    ok(/@estoquechapas\.invalid$/.test(u), 'selo do topo com o login (teste local)', u);
    ok(await avaliar(`document.body.innerText.includes(${JSON.stringify(u)})`), 'login visível na tela');
  });

  await teste('N2: gravação feita pela própria tela (mesma origem) é aceita e registra o usuário', async () => {
    const op = 'nav-ok-' + randomUUID();
    const s = await avaliar(`fetch('/api/inventory',{method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(entrada(op))}}).then(r=>r.status)`);
    igual(s, 200, 'POST da tela: 200 (o navegador enviou Origin e Sec-Fetch-Site same-origin)');
    const ev = await existe(op);
    ok(ev.length === 1 && /@estoquechapas\.invalid$/.test(ev[0].actor), 'movimentação com o usuário', ev);
  });

  await teste('N3: outra origem (localhost:3000, outro site) não grava por fetch', async () => {
    await abrir('http://localhost:3000/');
    const op1 = 'nav-csrf-' + randomUUID(), op2 = 'nav-csrf-' + randomUUID();
    const r1 = await avaliar(`fetch('${APP}/api/inventory',{method:'POST',mode:'no-cors',credentials:'include',headers:{'Content-Type':'text/plain'},body:${JSON.stringify(entrada(op1))}}).then(r=>r.type,e=>'erro')`);
    const r2 = await avaliar(`fetch('${APP}/api/inventory',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:${JSON.stringify(entrada(op2))}}).then(r=>r.status,e=>'bloqueado')`);
    igual(r2, 'bloqueado', 'JSON de outra origem: o navegador bloqueia (sem permissão CORS)');
    ok(r1 === 'opaque' || r1 === 'erro', 'text/plain sem CORS: resposta opaca', r1);
    await espera(300);
    igual([(await existe(op1)).length, (await existe(op2)).length], [0, 0], 'nada gravado');
  });

  await teste('N4: formulário que se envia sozinho em outra origem (mesmo site, outra porta) é recusado', async () => {
    const op = 'nav-form-' + randomUUID();
    await abrir(`http://127.0.0.1:${portaMal}/?op=${op}`);
    let texto = '';
    for (let t = 0; t < 60 && !/error/.test(texto); t++) { await espera(100); texto = await avaliar('document.body ? document.body.innerText : ""').catch(() => ''); }
    ok(/Origem inválida/.test(texto), 'o servidor respondeu "Origem inválida." ao formulário', texto.slice(0, 200));
    igual((await existe(op)).length, 0, 'nada gravado');
    igual(Number((await bd.query("SELECT count(*) n FROM catalog_clients WHERE name LIKE 'CSRF-%'")).rows[0].n), 0, 'nenhum cadastro CSRF-* criado');
  });

  await teste('N5: ficha da chapa: plano cancelado não aparece em "Planos associados" e continua no histórico', async () => {
    await abrir(APP + '/');
    const sufixo = randomUUID().slice(0, 8).toUpperCase(), nf = 'NAV-FICHA-' + sufixo, canc = 'PLANO-CANC-' + sufixo, ativo = 'PLANO-ATIVO-' + sufixo;
    // Movimentações feitas pela própria tela (mesma origem): entrada, reserva cancelada e reserva ativa.
    const r = await avaliar(`(async () => {
      const post = b => fetch('/api/inventory', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...b, operationId: crypto.randomUUID()})}).then(r => r.json());
      const s = await fetch('/api/inventory', {cache: 'no-store'}).then(r => r.json());
      const e = await post({action: 'entry', clientId: 'CLIENT_EMPRESA', materialId: 'MAT_CARBON', alloyId: s.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id,
        thicknessId: s.thicknesses.find(t => t.active).id, nf: ${JSON.stringify(nf)}, nfItem: '1', report: 'NAV', arrived: '2026-10-25', location: 'A-14', destination: 'store', quantity: 3, width: 500, height: 400, points: []});
      const reserva = plan => post({action: 'reserve', itemId: e.itemId, quantity: 1, plan, destination: 'store', expected: false});
      await reserva(${JSON.stringify(canc)});
      const s2 = await fetch('/api/inventory', {cache: 'no-store'}).then(r => r.json());
      const c = await post({action: 'cancel_reservation', reservationId: s2.reservations.find(x => x.plan === ${JSON.stringify(canc)}).id});
      const a = await reserva(${JSON.stringify(ativo)});
      return {itemId: e.itemId, cancelou: c.ok === true, ativa: a.ok === true};
    })()`);
    ok(r.itemId && r.cancelou && r.ativa, 'entrada, cancelamento e nova reserva gravados pela tela', r);
    await abrir(APP + '/');
    const clicar = async (expr, desc) => { for (let t = 0; t < 100; t++) { if (await avaliar(`(() => { const b = ${expr}; if (b) { b.click(); return true; } return false; })()`)) return; await espera(100); } throw Error('não encontrei: ' + desc); };
    await clicar(`[...document.querySelectorAll('button')].find(b => b.innerText.includes('Ver estoque'))`, 'botão "Ver estoque"');
    // Busca pela NF, como o usuário: com muitos lotes no banco descartável a chapa pode não estar na 1ª página
    // (25 linhas, ordem por data) — foi o que fez este teste falhar com 242 lotes em 2026-10-26.
    await clicar(`(() => { const i = document.querySelector('input[placeholder^="Busca geral"]'); if (!i) return null;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(nf)}); i.dispatchEvent(new Event('input', {bubbles: true})); return {click() {}}; })()`, 'busca geral');
    await clicar(`document.querySelector('[aria-label=${JSON.stringify('Abrir ficha do material ' + r.itemId)}]')`, 'ficha da chapa criada');
    let planos = '', historico = '';
    for (let t = 0; t < 100 && !planos; t++) { await espera(100);
      planos = await avaliar(`[...document.querySelectorAll('.trace-row')].find(d => d.innerText.includes('Planos associados'))?.innerText || ''`);
      historico = await avaliar(`document.querySelector('.trace-events')?.innerText || ''`); }
    ok(planos.includes(ativo), 'plano ativo listado na ficha', planos);
    ok(!planos.includes(canc) && !/cancelled/i.test(planos), 'plano cancelado fora de "Planos associados"', planos);
    ok(historico.includes(`Plano ${canc} cancelado`), 'cancelamento continua no histórico da ficha', historico.slice(0, 300));
  });

  await teste('N6: "Conferido por" do corte vem com o usuário identificado (não um nome fixo) e o evento registra quem confirmou na tela', async () => {
    await abrir(APP + '/');
    let u = '';
    for (let t = 0; t < 100 && !u; t++) { u = await avaliar(`document.querySelector('[data-usuario]')?.dataset.usuario || ''`); if (!u) await espera(100); }
    ok(u, 'usuário identificado', u);
    const sufixo = randomUUID().slice(0, 8).toUpperCase(), planoA = 'PLANO-CONF-A-' + sufixo, planoB = 'PLANO-CONF-B-' + sufixo;
    const r = await avaliar(`(async () => {
      const post = b => fetch('/api/inventory', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...b, operationId: crypto.randomUUID()})}).then(r => r.json());
      const s = await fetch('/api/inventory', {cache: 'no-store'}).then(r => r.json());
      const e = await post({action: 'entry', clientId: 'CLIENT_EMPRESA', materialId: 'MAT_CARBON', alloyId: s.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id,
        thicknessId: s.thicknesses.find(t => t.active).id, nf: 'NAV-CONF-${sufixo}', nfItem: '1', report: 'NAV', arrived: '2026-10-26', location: 'A-14', destination: 'store', quantity: 2, width: 500, height: 400, points: []});
      const a = await post({action: 'reserve', itemId: e.itemId, quantity: 1, plan: ${JSON.stringify(planoA)}, destination: 'store', expected: false});
      const b = await post({action: 'reserve', itemId: e.itemId, quantity: 1, plan: ${JSON.stringify(planoB)}, destination: 'store', expected: false});
      return {itemId: e.itemId, ok: a.ok === true && b.ok === true};
    })()`);
    ok(r.itemId && r.ok, 'entrada e duas reservas gravadas pela tela', r);
    await abrir(APP + '/');
    for (let t = 0; t < 100 && !(await avaliar(`!!document.querySelector('[data-usuario]')?.dataset.usuario`)); t++) await espera(100);
    const clicar = async (expr, desc) => { for (let t = 0; t < 100; t++) { if (await avaliar(`(() => { const b = ${expr}; if (b) { b.click(); return true; } return false; })()`)) return; await espera(100); } throw Error('não encontrei: ' + desc); };
    const campo = `[...document.querySelectorAll('label')].find(l => (l.querySelector('span')?.innerText || '').startsWith('Conferido por'))?.querySelector('input')`;
    const confirmar = async (plano, novoValor) => {
      await clicar(`[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Planos e cortes')`, 'menu "Planos e cortes"');
      await clicar(`[...document.querySelectorAll('.operation')].find(d => d.querySelector('h3')?.innerText === ${JSON.stringify(plano)})?.querySelector('button.primary')`, 'botão "Confirmar corte" de ' + plano);
      let valor = null;
      for (let t = 0; t < 100 && valor === null; t++) { valor = await avaliar(`${campo}?.value ?? null`); if (valor === null) await espera(100); }
      const dica = await avaliar(`document.body.innerText.includes('Preenchido com o usuário identificado (' + ${JSON.stringify(u)} + ')')`);
      if (novoValor !== undefined) await avaliar(`(() => { const i = ${campo}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(novoValor)}); i.dispatchEvent(new Event('input', {bubbles: true})); })()`);
      await clicar(`[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Confirmar corte e baixa' && !b.disabled)`, 'botão "Confirmar corte e baixa"');
      let linha;
      for (let t = 0; t < 100 && !linha; t++) { await espera(100);
        linha = (await bd.query(`SELECT r.confirmed_by, e.actor, e.description FROM reservations r JOIN events e ON e.operation_id = 'cut:' || r.id
          WHERE r.plan = $1 AND r.status = 'cut'`, [plano])).rows[0]; }
      return {valor, dica, linha};
    };
    const a = await confirmar(planoA);
    igual(a.valor, u, '"Conferido por" pré-preenchido com o login identificado (antes: nome fixo)');
    ok(a.dica, 'a tela explica que o campo veio do usuário identificado');
    ok(a.linha && a.linha.confirmed_by === u && a.linha.actor === u, 'corte gravado: conferido por = login; actor = login', a.linha);
    const b = await confirmar(planoB, 'Conferente Manual NAV');
    igual(b.valor, u, 'segundo corte também abre com o login');
    ok(b.linha && b.linha.confirmed_by === 'Conferente Manual NAV', 'campo continua editável: grava o nome digitado', b.linha);
    ok(b.linha && b.linha.actor === u && /conferido por Conferente Manual NAV$/.test(b.linha.description), 'o evento mantém quem confirmou na tela (actor) e quem conferiu (descrição)', b.linha);
    igual(Number((await bd.query(`SELECT count(*) n FROM events e JOIN reservations r ON e.operation_id = 'cut:' || r.id WHERE r.plan = ANY($1)`, [[planoA, planoB]])).rows[0].n), 2, 'exatamente 1 evento de corte por plano');
  });

  await teste('N7: alerta de 2.000 kg por gaveta (só aviso, não bloqueia): a tela lista exatamente as gavetas acima do limite, com o peso calculado dos dados da API', async () => {
    await abrir(APP + '/');
    // Peso físico por gaveta recalculado aqui a partir da API (chapas guardadas com quantidade > 0; área × espessura × densidade).
    // Locais digitados fora do padrão ("a1", "A 01") contam na gaveta normalizada (A-01), como em app/core.ts (drawerKey);
    // a 1ª versão deste teste não normalizava e reprovou com uma chapa antiga em "a1" (a tela estava certa).
    const pesos = `(s => { const kg = {}; const norm = raw => { const t = String(raw ?? '').trim(), m = /^([A-Z])\\s*-?\\s*0*(\\d{1,3})$/.exec(t.toUpperCase());
        const max = m ? {A: 20, B: 12, C: 4}[m[1]] : 0, n = m ? Number(m[2]) : 0;
        return max && n >= 1 && n <= max ? m[1] + '-' + String(n).padStart(2, '0') : t.replace(/\\s+/g, ' ').toUpperCase(); };
      for (const i of s.items) if (i.status === 'stored' && i.quantity > 0) { const k = norm(i.location);
      kg[k] = (kg[k] || 0) + i.area * i.thickness * (i.density ?? 0) / 1e6 * i.quantity; } return kg; })`;
    // Leva a gaveta (do padrão) mais leve para acima de 2.000 kg com UMA entrada pela própria tela (mesma origem).
    const r = await avaliar(`(async () => {
      const s = await fetch('/api/inventory', {cache: 'no-store'}).then(r => r.json()), kg = ${pesos}(s);
      const gavetas = []; for (const [l, n] of [['A', 20], ['B', 12], ['C', 4]]) for (let i = 1; i <= n; i++) gavetas.push(l + '-' + String(i).padStart(2, '0'));
      const alvo = gavetas.sort((a, b) => (kg[a] || 0) - (kg[b] || 0))[0], antes = kg[alvo] || 0;
      const esp = s.thicknesses.find(t => t.active), mat = s.materials.find(m => m.id === 'MAT_CARBON');
      const unidade = 3000 * 1500 * Number(esp.value) * Number(mat.density) / 1e6, qtd = Math.max(1, Math.ceil((2000 - antes + 1) / unidade));
      const e = await fetch('/api/inventory', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action: 'entry', clientId: 'CLIENT_EMPRESA',
        materialId: 'MAT_CARBON', alloyId: s.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id, thicknessId: esp.id, nf: 'NAV-PESO-' + Date.now(), nfItem: '1', report: 'NAV',
        arrived: '2026-10-27', location: alvo, destination: 'store', quantity: qtd, width: 3000, height: 1500, points: [], operationId: crypto.randomUUID()})}).then(r => r.json());
      const s2 = await fetch('/api/inventory', {cache: 'no-store'}).then(r => r.json()), kg2 = ${pesos}(s2);
      const acima = Object.entries(kg2).filter(([, v]) => Math.round(v * 100) / 100 > 2000).map(([k, v]) => [k, Math.round(v * 100) / 100]).sort();
      return {ok: e.ok === true, alvo, antes, depois: kg2[alvo], qtd, acima, abaixo: Object.values(kg2).filter(v => v <= 2000).length};
    })()`);
    ok(r.ok && r.depois > 2000 && r.antes <= 2000, `entrada levou ${r.alvo} de ${r.antes?.toFixed(2)} kg para ${r.depois?.toFixed(2)} kg (${r.qtd} chapa(s))`, r);
    ok(r.abaixo > 0, 'há gavetas abaixo do limite (que não podem aparecer no alerta)', r.abaixo);
    await abrir(APP + '/');
    let botao = '';
    for (let t = 0; t < 100 && !botao; t++) { await espera(100); botao = await avaliar(`document.querySelector('button.weight-alert')?.getAttribute('aria-label') || ''`); }
    igual(botao, `${r.acima.length} gaveta(s) acima de 2.000 kg`, 'botão do alerta com a contagem correta');
    await avaliar(`document.querySelector('button.weight-alert').click()`);
    let itens = [];
    for (let t = 0; t < 50 && !itens.length; t++) { await espera(100); itens = await avaliar(`[...document.querySelectorAll('.weight-alert-panel li')].map(li => [...li.querySelectorAll('span')].map(s => s.innerText))`); }
    const tela = itens.map(([g, kg]) => [g.replace('Gaveta ', ''), Number(kg.replace(' kg armazenados', '').replace(/\./g, '').replace(',', '.'))]).sort();
    igual(JSON.stringify(tela), JSON.stringify(r.acima), 'painel = exatamente as gavetas acima de 2.000 kg, com o mesmo peso (tela × cálculo independente)');
    ok(tela.some(([g]) => g === r.alvo), `a gaveta ${r.alvo} aparece no alerta`, tela);
    // Só aviso: a entrada que passou do limite foi gravada normalmente (o bloqueio automático não está implementado).
    igual(Number((await bd.query(`SELECT count(*) n FROM items WHERE location = $1 AND status = 'stored'`, [r.alvo])).rows[0].n) > 0, true, 'entrada acima do limite gravada (alerta, sem bloqueio)');
  });
} finally {
  try { ws.close(); } catch {}
  edge.kill(); mal.close(); await bd.end();
}
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nNavegador real (Edge) × CSRF: ${res.length - f.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações.`);
process.exitCode = f.length ? 1 : 0;
