// Conferência SOMENTE LEITURA do site em uso (http://127.0.0.1:3000) depois de uma atualização: a tela abre, a planilha
// carrega os mesmos registros da API, o teclado e o botão direito funcionam, e — sem a migração 0003 no banco — os
// históricos e a etiqueta mostram o aviso em vez de quebrar. GARANTIA: o próprio navegador recusa qualquer pedido à API
// que não seja leitura (GET), pelo protocolo DevTools; nada pode ser gravado no banco do site.
// Uso: node testes/navegador-site-somente-leitura.mjs
import {spawn} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {SAIDA, ok, igual, teste, resultadosDosTestes} from './apoio.mjs';

const APP = 'http://127.0.0.1:3000', EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
mkdirSync(SAIDA, {recursive: true});
const porta = await portaLivre(), perfil = path.join(SAIDA, 'edge-leitura-' + Date.now());
mkdirSync(perfil, {recursive: true});
const edge = spawn(EDGE, ['--headless=new', '--window-size=1500,950', `--remote-debugging-port=${porta}`, `--user-data-dir=${perfil}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-sync', '--disable-background-networking', 'about:blank'], {stdio: 'ignore'});
let v; for (let t = 0; t < 100 && !v; t++) { await espera(150); v = await fetch(`http://127.0.0.1:${porta}/json/version`).then(r => r.json(), () => null); }
const alvo = await (await fetch(`http://127.0.0.1:${porta}/json/new?about:blank`, {method: 'PUT'})).json();
const ws = new WebSocket(alvo.webSocketDebuggerUrl); await new Promise((r, e) => { ws.onopen = r; ws.onerror = e; });
let seq = 0; const pend = new Map(), eventos = [], recusados = [];
const cdp = (method, params = {}) => new Promise((r, e) => { const id = ++seq; pend.set(id, d => d.error ? e(Error(method + ': ' + d.error.message)) : r(d.result)); ws.send(JSON.stringify({id, method, params})); });
ws.onmessage = m => {
  const d = JSON.parse(m.data);
  if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); return; }
  if (d.method === 'Fetch.requestPaused') {   // trava: só leitura chega ao servidor
    const {requestId, request} = d.params;
    if (request.method !== 'GET' && request.method !== 'HEAD') { recusados.push(request.method + ' ' + request.url); cdp('Fetch.failRequest', {requestId, errorReason: 'BlockedByClient'}); }
    else cdp('Fetch.continueRequest', {requestId});
    return;
  }
  if (d.method) eventos.push(d);
};
await cdp('Page.enable'); await cdp('Runtime.enable');
await cdp('Fetch.enable', {patterns: [{urlPattern: '*/api/*', requestStage: 'Request'}]});
const avaliar = async expr => { const r = await cdp('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true}); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
async function ate(expr, ms = 8000) { for (let t = 0; t < ms / 100; t++) { const x = await avaliar(expr); if (x) return x; await espera(100); } return null; }
async function clicar(css, button = 'left') {
  const p = await avaliar(`(()=>{const e=document.querySelector(${JSON.stringify(css)}); if(!e) return null; e.scrollIntoView({block:'center',inline:'center'}); const r=e.getBoundingClientRect(); return {x:r.left+Math.min(r.width/2,40),y:r.top+r.height/2};})()`);
  if (!p) throw Error('não encontrado: ' + css);
  await cdp('Input.dispatchMouseEvent', {type: 'mousePressed', x: p.x, y: p.y, button, buttons: button === 'left' ? 1 : 2, clickCount: 1});
  await cdp('Input.dispatchMouseEvent', {type: 'mouseReleased', x: p.x, y: p.y, button, buttons: 0, clickCount: 1}); await espera(150);
}
async function tecla(key, vk) { await cdp('Input.dispatchKeyEvent', {type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: vk}); await cdp('Input.dispatchKeyEvent', {type: 'keyUp', key, code: key, windowsVirtualKeyCode: vk}); await espera(120); }

try {
  let api;
  await teste('L1: o site abre com o usuário e a planilha mostra os mesmos registros da API', async () => {
    eventos.length = 0; await cdp('Page.navigate', {url: APP + '/'});
    ok(await ate(`!!document.querySelector('[data-usuario]')?.dataset.usuario`), 'tela carregada');
    api = await avaliar(`fetch('/api/inventory').then(r=>r.json())`);
    await avaliar(`[...document.querySelectorAll('nav button')].find(b=>b.innerText.includes('Estoque'))?.click()`);
    ok(await ate(`!!document.querySelector('.sheet-grid')`), 'planilha visível');
    const ativos = api.items.filter(i => i.status === 'stored' && i.quantity > 0).length;
    ok(await ate(`document.querySelector('.stock-result-bar')?.innerText.includes('${ativos} registros ativos')`), `${ativos} registros ativos, como na API`, await avaliar(`document.querySelector('.stock-result-bar')?.innerText`));
    ok(await avaliar(`[...document.querySelectorAll('.sheet-grid th .stock-sort-button span')].map(s=>s.innerText).includes('Gaveta')`), 'cabeçalho Gaveta');
  });
  await teste('L2: seleção e setas funcionam (sem gravar nada)', async () => {
    const primeira = await avaliar(`document.querySelector('.sheet-grid tbody td[data-cell]')?.dataset.cell`);
    await clicar(`td[data-cell="${primeira}"]`);
    igual(await avaliar(`document.querySelector('td.sheet-active')?.dataset.cell`), primeira, 'célula selecionada');
    await tecla('ArrowRight', 39);
    ok((await avaliar(`document.querySelector('td.sheet-active')?.dataset.cell`)).endsWith(':1'), 'seta para a direita');
  });
  await teste('L3: histórico pelo botão direito — sem a migração 0003, aviso claro (não quebra)', async () => {
    const cel = await avaliar(`document.querySelector('td.sheet-active')?.dataset.cell`);
    await clicar(`td[data-cell="${cel}"]`, 'right');
    ok(await ate(`!!document.querySelector('.sheet-menu')`), 'menu aberto');
    await avaliar(`[...document.querySelectorAll('.sheet-menu button')].find(b=>b.innerText.includes('desta célula')).click()`);
    const t = await ate(`(document.querySelector('.sheet-modal')?.innerText||'').match(/atualização 0003 pendente|Edições registradas/)?.[0]`);
    ok(t, 'janela de histórico respondeu', await avaliar(`document.querySelector('.sheet-modal')?.innerText`));
    await tecla('Escape', 27);
  });
  await teste('L4: ficha e etiqueta abrem; etiqueta sem a quantidade', async () => {
    const id = (await avaliar(`document.querySelector('td.sheet-active')?.dataset.cell`)).split(':')[0];
    await avaliar(`document.querySelector('button[aria-label="Abrir ficha do material ${id}"]').click()`);
    ok(await ate(`!!document.querySelector('.modal .details')`), 'ficha aberta');
    await avaliar(`[...document.querySelectorAll('.modal button')].find(b=>b.innerText.trim()==='Etiqueta').click()`);
    const txt = await ate(`document.querySelector('.print-label')?.innerText`);
    ok(txt && txt.includes(id) && !/·\s*\d+\s+un\./.test(txt), 'etiqueta com o código e sem a quantidade', txt);
  });
  await teste('L5: nenhum pedido de gravação saiu do navegador', async () => { igual(recusados, [], 'só leituras'); });
} finally { try { ws.close(); } catch {} edge.kill(); }
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nSite em uso (somente leitura): ${res.length - f.length}/${res.length} testes aprovados.`);
process.exitCode = f.length ? 1 : 0;
