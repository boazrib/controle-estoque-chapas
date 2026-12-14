// Filtros individuais por COLUNA da tabela de estoque no NAVEGADOR REAL (Edge sem janela) e consistência com a API.
// Só LEITURA (nenhuma gravação). Pré-requisito: app em 127.0.0.1:3000 (npm run start:local, ESTOQUE_CHAPAS_DB=postgres,
// banco descartável) — o mesmo do navegador-csrf.mjs. Uso: node testes/navegador-filtros.mjs
import {spawn} from 'node:child_process';
import {rmSync} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const APP = 'http://127.0.0.1:3000', EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
let aprovados = 0, reprovados = 0, verif = 0;
const ok = (c, m, d) => { verif++; if (!c) throw Error(m + (d !== undefined ? ' | ' + JSON.stringify(d).slice(0, 300) : '')); };
async function teste(nome, fn) { try { await fn(); aprovados++; console.log('ok     ' + nome); } catch (e) { reprovados++; console.log('FALHOU ' + nome + '\n       ' + e.message); } }

const portaCdp = await portaLivre(), perfil = path.join(os.tmpdir(), 'ec-filtros-edge-' + Date.now());
const edge = spawn(EDGE, ['--headless=new', '--window-size=1500,900', `--remote-debugging-port=${portaCdp}`, `--user-data-dir=${perfil}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-sync', '--disable-background-networking', 'about:blank'], {stdio: 'ignore'});
let versao; for (let t = 0; t < 100 && !versao; t++) { await espera(150); versao = await fetch(`http://127.0.0.1:${portaCdp}/json/version`).then(r => r.json(), () => null); }
const alvo = await (await fetch(`http://127.0.0.1:${portaCdp}/json/new?about:blank`, {method: 'PUT'})).json();
const ws = new WebSocket(alvo.webSocketDebuggerUrl); await new Promise((r, e) => { ws.onopen = r; ws.onerror = e; });
let seq = 0; const pend = new Map(), eventos = [], erros = [];
ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); return; }
  if (d.method === 'Runtime.exceptionThrown') erros.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); eventos.push(d); };
const cdp = (method, params = {}) => new Promise((r, e) => { const id = ++seq; pend.set(id, d => d.error ? e(Error(method + ': ' + d.error.message)) : r(d.result)); ws.send(JSON.stringify({id, method, params})); });
await cdp('Page.enable'); await cdp('Runtime.enable');
const avaliar = async expr => { const r = await cdp('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true}); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
const ate = async (expr, ms = 8000) => { for (let t = 0; t < ms / 100; t++) { const v = await avaliar(expr).catch(() => null); if (v) return v; await espera(100); } return null; };
// Contagem "N registros encontrados" e valores de uma coluna nas linhas visíveis (todas as páginas: 100 por página).
const encontrados = () => avaliar(`Number((document.body.innerText.match(/(\\d+) registros? encontrados?/)||[])[1]??-1)`);
const colunaVisivel = (indice) => avaliar(`[...document.querySelectorAll('.stock-grid tbody tr')].map(r=>r.children[${indice}]?.innerText.split('\\n')[0].trim())`);
const abrirFiltro = (titulo) => avaliar(`(()=>{const b=document.querySelector('[aria-label="Filtrar coluna ${titulo}"]');if(!b)return false;b.click();return true})()`);
const digitar = (texto) => avaliar(`(()=>{const i=document.querySelector('[aria-label="Digite para filtrar esta coluna"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(texto)});i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
const botaoPopover = (texto) => avaliar(`(()=>{const b=[...document.querySelectorAll('.stock-filter-popover button')].find(x=>x.innerText.trim().includes(${JSON.stringify(texto)}));if(!b)return false;b.click();return true})()`);

try {
  const api = await (await fetch(APP + '/api/inventory')).json();
  const lotes = Object.fromEntries(api.lots.map(l => [l.id, l]));
  const atuais = api.items.filter(i => i.status === 'stored' && i.quantity > 0);
  await cdp('Page.navigate', {url: APP + '/'}); await ate(`document.querySelector('[data-usuario]')?.dataset.usuario`);
  await avaliar(`[...document.querySelectorAll('.sidebar button, .sidebar a')].find(x=>x.innerText.trim().startsWith('Estoque de materiais')).click()`);
  ok(await ate(`!!document.querySelector('.stock-grid tbody tr')`), 'tabela de estoque carregada');
  await avaliar(`(()=>{const s=[...document.querySelectorAll('.stock-pagination select')][0];Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,'100');s.dispatchEvent(new Event('change',{bubbles:true}))})()`); await espera(300);
  const total = await encontrados();

  await teste('F1: sem filtros, a tela mostra o mesmo número de registros que a API (itens guardados com saldo)', async () => {
    igual(total, atuais.length, 'registros na tela × API');
  });
  const cliente = Object.entries(atuais.reduce((a, i) => (a[lotes[i.lot_id].client] = (a[lotes[i.lot_id].client] || 0) + 1, a), {})).sort((a, b) => a[1] - b[1]).find(([, n]) => n >= 1 && n < atuais.length)[0];
  await teste('F2: filtro digitado na coluna "Cliente / proprietário" — só linhas do cliente, contagem igual à da API', async () => {
    ok(await abrirFiltro('Cliente / proprietário'), 'abriu o filtro da coluna'); await digitar(cliente); await espera(400);
    const esperado = atuais.filter(i => lotes[i.lot_id].client.toLocaleLowerCase('pt-BR').includes(cliente.toLocaleLowerCase('pt-BR'))).length;
    igual(await encontrados(), esperado, `registros com "${cliente}"`);
    ok((await colunaVisivel(1)).every(v => v.toLocaleLowerCase('pt-BR').includes(cliente.toLocaleLowerCase('pt-BR'))), 'todas as linhas visíveis são do cliente');
    ok(await avaliar(`!!document.querySelector('[aria-label="Filtrar coluna Cliente / proprietário"].stock-filter-applied')`), 'ícone indica filtro ativo');
  });
  await teste('F3: segundo filtro em outra coluna ("Gaveta", antes "Local armazenagem") combina com o primeiro (E lógico)', async () => {
    await botaoPopover('Concluir');
    const doCliente = atuais.filter(i => lotes[i.lot_id].client.toLocaleLowerCase('pt-BR').includes(cliente.toLocaleLowerCase('pt-BR')));
    const local = doCliente[0].location;
    ok(await abrirFiltro('Gaveta'), 'abriu o filtro de Gaveta'); await digitar(local); await espera(400);
    const esperado = doCliente.filter(i => String(i.location).toLocaleLowerCase('pt-BR').includes(String(local).toLocaleLowerCase('pt-BR'))).length;
    igual(await encontrados(), esperado, `cliente "${cliente}" E local "${local}"`);
    await botaoPopover('Limpar esta coluna'); await espera(300);
    igual(await encontrados(), doCliente.length, '"Limpar esta coluna" remove só o filtro de Local');
    await botaoPopover('Concluir');
  });
  await teste('F4: seleção de VALORES (caixas) na coluna "Material" e limpeza de todos os filtros', async () => {
    await abrirFiltro('Cliente / proprietário'); await botaoPopover('Limpar esta coluna'); await botaoPopover('Concluir'); await espera(300);
    igual(await encontrados(), total, 'voltou ao total');
    const material = atuais[0].material;
    ok(await abrirFiltro('Material'), 'abriu o filtro de Material');
    ok(await avaliar(`(()=>{const l=[...document.querySelectorAll('.stock-filter-option')].find(x=>x.innerText.trim()===${JSON.stringify(material)});if(!l)return false;l.querySelector('input').click();return true})()`), 'caixa do valor');
    await espera(400);
    igual(await encontrados(), atuais.filter(i => i.material === material).length, `só "${material}"`);
    await botaoPopover('Limpar esta coluna'); await botaoPopover('Concluir'); await espera(300);
    igual(await encontrados(), total, 'total depois de limpar');
  });
  await teste('F5: filtro sem correspondência mostra "Nenhuma chapa encontrada" e "Limpar filtros" restaura', async () => {
    await abrirFiltro('Cliente / proprietário'); await digitar('zzz-nao-existe-' + Date.now()); await espera(400);
    igual(await encontrados(), 0, 'zero registros');
    ok(await avaliar(`document.body.innerText.includes('Nenhuma chapa encontrada')`), 'mensagem');
    await botaoPopover('Concluir'); await avaliar(`[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='Limpar filtros').click()`); await espera(400);
    igual(await encontrados(), total, 'restaurado');
    igual(erros, [], 'sem erros na página');
  });
} finally { try { ws.close(); } catch {} edge.kill(); await espera(800); try { rmSync(perfil, {recursive: true, force: true}); } catch {} }
function igual(a, b, m) { ok(JSON.stringify(a) === JSON.stringify(b), m, {obtido: a, esperado: b}); }
console.log(`\nFiltros por coluna (Edge): ${aprovados}/${aprovados + reprovados} testes aprovados, ${verif} verificações.`);
process.exitCode = reprovados ? 1 : 0;
