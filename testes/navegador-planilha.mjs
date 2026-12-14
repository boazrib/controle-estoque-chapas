// Etapas 3 e 4 — teste com NAVEGADOR REAL (Edge sem janela, perfil temporário) da planilha do estoque: teclado, mouse,
// botão direito, edição, copiar e colar com prévia, confirmações (lote, peso), ajuste, correção administrativa, históricos,
// preservação de filtros e ordenação, etiqueta versionada e formulário de entrada. Eventos de teclado e mouse são
// enviados pelo protocolo DevTools (os mesmos que um usuário gera); cada gravação é conferida no banco de testes.
// Pré-requisitos: app em 127.0.0.1:3000 ligado ao banco descartável estoque_chapas_e2e_teste (com a migração 0003) e
//   DATABASE_URL apontando para ele. Os registros do teste levam a marca NAV<data> na nota fiscal.
// Uso: node --import ./testes/resolver-ts.mjs testes/navegador-planilha.mjs
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
import {SAIDA, ok, igual, teste, resultadosDosTestes} from './apoio.mjs';

const URL_BD = process.env.DATABASE_URL ?? '';
if (!/\/estoque_chapas_e2e_teste(\?|$)/.test(URL_BD)) throw Error('Recusado: DATABASE_URL precisa apontar para o banco descartável estoque_chapas_e2e_teste.');
const APP = 'http://127.0.0.1:3000', EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const bd = new pg.Pool({connectionString: URL_BD, max: 2});
const linha = async (sql, args = []) => (await bd.query(sql, args)).rows[0];
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const RUN = 'NAV' + Date.now().toString(36).toUpperCase();
mkdirSync(SAIDA, {recursive: true});

// ---------- navegador
const portaCdp = await portaLivre(), perfil = path.join(SAIDA, 'edge-planilha-' + Date.now());
mkdirSync(perfil, {recursive: true});
const edge = spawn(EDGE, ['--headless=new', '--window-size=1500,950', `--remote-debugging-port=${portaCdp}`, `--user-data-dir=${perfil}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-sync', '--disable-background-networking', 'about:blank'], {stdio: 'ignore'});
let versao;
for (let t = 0; t < 100 && !versao; t++) { await espera(150); versao = await fetch(`http://127.0.0.1:${portaCdp}/json/version`).then(r => r.json(), () => null); }
if (!versao) throw Error('Edge não abriu o protocolo DevTools.');
const alvo = await (await fetch(`http://127.0.0.1:${portaCdp}/json/new?about:blank`, {method: 'PUT'})).json();
const ws = new WebSocket(alvo.webSocketDebuggerUrl);
await new Promise((r, e) => { ws.onopen = r; ws.onerror = e; });
let seq = 0; const pend = new Map(), eventos = [], dialogos = [];
let aceitarDialogo = true;   // resposta às janelas de confirmação do navegador (window.confirm)
const cdp = (method, params = {}) => new Promise((r, e) => { const id = ++seq; pend.set(id, d => d.error ? e(Error(method + ': ' + d.error.message)) : r(d.result)); ws.send(JSON.stringify({id, method, params})); });
ws.onmessage = m => {
  const d = JSON.parse(m.data);
  if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); return; }
  if (d.method === 'Page.javascriptDialogOpening') { dialogos.push(d.params.message); cdp('Page.handleJavaScriptDialog', {accept: aceitarDialogo}); }
  if (d.method) eventos.push(d);
};
await cdp('Page.enable'); await cdp('Runtime.enable');
async function abrir(url) {
  eventos.length = 0; await cdp('Page.navigate', {url});
  for (let t = 0; t < 200; t++) { if (eventos.some(e => e.method === 'Page.loadEventFired')) return; await espera(50); }
  throw Error('página não carregou: ' + url);
}
const avaliar = async expr => { const r = await cdp('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true}); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
const J = JSON.stringify;
async function ate(expr, ms = 8000) { for (let t = 0; t < ms / 100; t++) { const v = await avaliar(expr); if (v) return v; await espera(100); } return null; }
async function ponto(css) {
  return avaliar(`(()=>{const e=document.querySelector(${J(css)}); if(!e) return null; e.scrollIntoView({block:'center',inline:'center'}); const r=e.getBoundingClientRect(); return {x:r.left+Math.min(r.width/2,40),y:r.top+r.height/2};})()`);
}
async function clicar(css, {button = 'left', clicks = 1, modifiers = 0} = {}) {
  const p = await ponto(css); if (!p) throw Error('elemento não encontrado: ' + css);
  for (let c = 1; c <= clicks; c++) {
    await cdp('Input.dispatchMouseEvent', {type: 'mousePressed', x: p.x, y: p.y, button, buttons: button === 'left' ? 1 : 2, clickCount: c, modifiers});
    await cdp('Input.dispatchMouseEvent', {type: 'mouseReleased', x: p.x, y: p.y, button, buttons: 0, clickCount: c, modifiers});
  }
  await espera(120);
}
const TECLAS = {Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'],
  ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'], Home: [36, 'Home'], End: [35, 'End'], F2: [113, 'F2']};
async function tecla(key, modifiers = 0, commands) {
  const [vk, code, text] = TECLAS[key] ?? [key.toUpperCase().charCodeAt(0), 'Key' + key.toUpperCase(), key];
  const comTexto = text && !(modifiers & 2);
  await cdp('Input.dispatchKeyEvent', {type: comTexto ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers, ...(comTexto ? {text} : {}), ...(commands ? {commands} : {})});
  await cdp('Input.dispatchKeyEvent', {type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers});
  await espera(90);
}
const digitar = async texto => { await cdp('Input.insertText', {text: texto}); await espera(90); };
// O campo de edição precisa ter o foco antes de digitar (ele é montado depois da tecla que o abriu).
const editorPronto = () => ate(`document.activeElement?.classList.contains('sheet-editor')`, 5000);
const SHIFT = 8, CTRL = 2;
const celula = (id, col) => `td[data-cell="${id}:${col}"]`;
const ativa = () => avaliar(`document.querySelector('td.sheet-active')?.dataset.cell ?? null`);
const status = () => avaliar(`document.querySelector('.sheet-status')?.innerText ?? ''`);
const aviso = () => avaliar(`document.querySelector('.sheet-notice')?.innerText ?? ''`);
const janela = () => avaliar(`document.querySelector('.sheet-modal')?.innerText ?? ''`);
const api = body => avaliar(`fetch('/api/inventory',{method:'POST',headers:{'Content-Type':'application/json'},body:${J(J({...body, operationId: randomUUID()}))}}).then(async r=>({status:r.status,body:await r.json()}))`);
const C = {arrived: 0, client: 1, thickness: 2, width: 3, height: 4, quantity: 5, kg: 6, material: 7, alloy: 8, characteristic: 9, nf: 10, report: 11, location: 12, usage: 13, id: 18};
const item = id => linha('SELECT * FROM items WHERE id=$1', [id]);
// Ordem real das linhas na tela (empates de data são ordenados pelo código, que é aleatório).
const ordem = () => avaliar(`[...document.querySelectorAll('.sheet-grid tbody tr')].map(tr=>tr.querySelector('td[data-cell]')?.dataset.cell.split(':')[0])`);
const abaixoDe = async id => { const o = await ordem(), i = o.indexOf(id); return o[Math.min(i + 1, o.length - 1)]; };
const nAud = id => linha('SELECT count(*)::int n FROM item_changes WHERE item_id=$1', [id]).then(r => r.n);

let A, B, P, R, H, cat, GAVETA, GAV_N;
try {
  await teste('B0: preparação — chapas do teste criadas pela própria API (mesma origem)', async () => {
    await abrir(APP + '/');
    ok(await ate(`!!document.querySelector('[data-usuario]')?.dataset.usuario`), 'tela carregada com usuário');
    const s = await avaliar(`fetch('/api/inventory').then(r=>r.json())`);
    const mat = s.materials.find(m => m.active && s.alloys.some(a => a.material_id === m.id && a.active));
    cat = {clientId: s.clients.find(c => c.active).id, materialId: mat.id, alloyId: s.alloys.find(a => a.material_id === mat.id && a.active).id, thicknessId: s.thicknesses.find(t => t.active).id};
    const novaEsp = Number((7 + Math.random()).toFixed(3));
    igual((await api({action: 'catalog_save', entity: 'thickness', value: novaEsp})).status, 200, 'espessura extra (para a correção)');
    cat.esp2 = novaEsp;
    const entrada = async (sufixo, qtd, extra = {}) => (await api({action: 'entry', ...cat, nf: `${RUN}-${sufixo}`, nfItem: '1', report: 'REL-' + sufixo, arrived: '2026-10-05',
      location: 'A-07', destination: 'store', quantity: qtd, width: 1000, height: 2000, points: [], ...extra})).body.itemId;
    A = await entrada('A', 3); B = await entrada('B', 4); P = await entrada('C', 3);
    const s2 = await avaliar(`fetch('/api/inventory').then(r=>r.json())`);
    const unidade = 1000 * 2000 * Number(s2.thicknesses.find(t => t.id === cat.thicknessId).value) * Number(s2.materials.find(m => m.id === cat.materialId).density) / 1e6;
    H = await entrada('H', Math.ceil(2100 / unidade), {location: 'C-03'});
    await api({action: 'reserve', itemId: B, quantity: 1, plan: RUN + '-PLANO-B', destination: 'store', expected: false});
    await api({action: 'reserve', itemId: P, quantity: 1, plan: RUN + '-PLANO-C', destination: 'store', expected: true});
    const res = (await avaliar(`fetch('/api/inventory').then(r=>r.json())`)).reservations.find(r => r.plan === RUN + '-PLANO-C');
    igual((await api({action: 'cut', reservationId: res.id, confirmedBy: 'Navegador'})).status, 200, 'corte');
    const ret = (await avaliar(`fetch('/api/inventory').then(r=>r.json())`)).returns.find(r => r.reservation_id === res.id);
    igual((await api({action: 'receive_return', returnId: ret.id, width: 500, height: 400, quantity: 1, location: 'B-02', destination: 'store', points: []})).status, 200, 'sobra recebida');
    R = (await linha('SELECT id FROM items WHERE parent_id=$1', [P])).id;
    ok(A && B && P && R && H, 'chapas: livre, com plano, mãe com retalho, pesada');
    // Gaveta de destino do teste de digitação: a gaveta B mais leve agora (o banco de testes acumula execuções).
    const pesos = new Map((await bd.query(`SELECT location, sum(area*thickness*coalesce(density,7.88)/1e6*quantity) kg FROM items
      WHERE status='stored' AND quantity>0 AND location LIKE 'B-%' GROUP BY location`)).rows.map(r => [r.location, Number(r.kg)]));
    // B-02 fica de fora: é a gaveta do retalho do teste (o filtro por gaveta do B13 precisa mostrar só a chapa A).
    GAV_N = Array.from({length: 12}, (_, k) => k + 1).filter(n => n !== 2).sort((a, b) => (pesos.get(`B-${String(a).padStart(2, '0')}`) ?? 0) - (pesos.get(`B-${String(b).padStart(2, '0')}`) ?? 0))[0];
    GAVETA = `B-${String(GAV_N).padStart(2, '0')}`;
    ok((pesos.get(GAVETA) ?? 0) < 1500, `gaveta ${GAVETA} com folga abaixo de 2.000 kg`);
  });

  await teste('B1: tela do estoque abre a planilha; busca geral mostra só as chapas do teste; cabeçalho "Gaveta"', async () => {
    await abrir(APP + '/');
    await ate(`!!document.querySelector('[data-usuario]')?.dataset.usuario`);
    await avaliar(`[...document.querySelectorAll('nav button')].find(b=>b.innerText.includes('Estoque'))?.click()`);
    ok(await ate(`!!document.querySelector('.sheet-grid')`), 'planilha visível');
    await clicar('input[aria-label="Busca geral de estoque"]'); await digitar(RUN);
    ok(await ate(`document.querySelectorAll('.sheet-grid tbody tr').length===5`), '5 linhas do teste (livre, plano, mãe, retalho, pesada)', await avaliar(`document.querySelectorAll('.sheet-grid tbody tr').length`));
    ok(await avaliar(`[...document.querySelectorAll('.sheet-grid th button.stock-sort-button span')].map(s=>s.innerText).includes('Gaveta')`), 'cabeçalho Gaveta');
  });

  await teste('B2: navegação pelo teclado — setas, Shift+setas, Home/End, Tab, Esc (seleção pelo código da chapa)', async () => {
    await clicar(celula(A, C.arrived));
    igual(await ativa(), `${A}:0`, 'clique seleciona a célula');
    await tecla('ArrowRight'); await tecla('ArrowRight');
    igual(await ativa(), `${A}:2`, 'setas para a direita');
    ok(/Esp\. mm/.test(await status()), 'barra de status mostra a coluna', await status());
    const primeira = (await ordem())[0];
    await clicar(celula(primeira, C.thickness));
    await tecla('ArrowDown');
    igual(await ativa(), `${await abaixoDe(primeira)}:2`, 'seta para baixo vai à próxima linha (ordem da tela)');
    await tecla('ArrowUp'); igual(await ativa(), `${primeira}:2`, 'seta para cima volta');
    // Intervalo a partir da primeira linha (sempre há uma linha abaixo dela).
    await clicar(celula(primeira, C.thickness));
    await tecla('ArrowRight', SHIFT); await tecla('ArrowDown', SHIFT);
    ok(/4 células selecionadas/.test(await status()), 'Shift+setas: intervalo 2×2', await status());
    igual(await ativa(), `${primeira}:2`, 'como no Excel: a célula ativa fica no ponto de partida');
    await tecla('Escape'); ok(!/células selecionadas/.test(await status()), 'Esc limpa o intervalo');
    await clicar(celula(A, C.thickness));
    await tecla('End'); igual(await ativa(), `${A}:18`, 'End: última coluna');
    await tecla('Home'); igual(await ativa(), `${A}:0`, 'Home: primeira coluna');
    await tecla('Tab'); igual(await ativa(), `${A}:1`, 'Tab avança');
    await tecla('Tab', SHIFT); igual(await ativa(), `${A}:0`, 'Shift+Tab volta');
  });

  await teste('B3: edição com Enter — digita, Enter salva no banco, auditoria registrada e seleção desce', async () => {
    const esperado = await abaixoDe(A);
    await clicar(celula(A, C.characteristic)); await tecla('Enter');
    ok(await editorPronto(), 'editor aberto com Enter, com o foco');
    await tecla('a', CTRL, ['selectAll']); await digitar('Característica pelo navegador'); await tecla('Enter');
    ok(await ate(`(document.querySelector('.sheet-notice')?.innerText||'').includes('salva')`), 'aviso de gravação', await aviso());
    igual((await item(A)).characteristic, 'Característica pelo navegador', 'gravado no banco');
    igual(await nAud(A), 1, 'auditoria');
    igual(await ativa(), `${esperado}:9`, 'Enter desceu uma linha (ou ficou, se era a última)');
  });

  await teste('B4: F2 e Esc — cancela sem gravar; duplo clique abre o editor', async () => {
    await clicar(celula(A, C.characteristic)); await tecla('F2');
    ok(await editorPronto(), 'F2 abre o editor');
    await digitar(' ALTERADO'); await tecla('Escape');
    ok(await ate(`!document.querySelector('.sheet-editor')`), 'Esc fecha');
    igual((await item(A)).characteristic, 'Característica pelo navegador', 'nada gravado');
    await clicar(celula(A, C.report), {clicks: 2});
    ok(await ate(`!!document.querySelector('.sheet-editor')`), 'duplo clique abre o editor');
    await tecla('Escape');
  });

  await teste('B5: começar a digitar abre o editor (Gaveta "b" + número vira B-NN); valor inválido mostra o erro e mantém o texto', async () => {
    await clicar(celula(A, C.location)); await tecla('b');
    ok(await editorPronto(), 'digitar uma letra abre o editor');
    igual(await avaliar(`document.querySelector('.sheet-editor').value`), 'b', 'a letra digitada substitui o conteúdo');
    await digitar(String(GAV_N)); await tecla('Enter');
    ok(await ate(`(document.querySelector('.sheet-notice')?.innerText||'').includes('etiqueta')`), 'aviso de etiqueta (gaveta é dado da etiqueta)', await aviso());
    igual((await item(A)).location, GAVETA, 'gravado e normalizado');
    await clicar(celula(A, C.location)); await tecla('Enter'); await editorPronto(); await tecla('a', CTRL, ['selectAll']); await digitar('Z9'); await tecla('Enter');
    ok(await ate(`/Não existe gaveta/.test(document.querySelector('.sheet-cell-message')?.innerText||'')`), 'erro na célula', await avaliar(`document.querySelector('.sheet-cell-message')?.innerText`));
    igual(await avaliar(`document.querySelector('.sheet-editor')?.value`), 'Z9', 'texto digitado mantido');
    // Com a célula em erro, clicar noutra célula não deixa a planilha presa: o foco volta à célula em edição, com o aviso.
    await clicar(celula(A, C.report));
    ok(await editorPronto(), 'foco de volta na célula com erro');
    ok(/pressione Esc para cancelar/.test(await aviso()), 'aviso de como sair', await aviso());
    igual(await ativa(), `${A}:${C.location}`, 'seleção não mudou');
    await tecla('Escape');
    ok(await ate(`!document.querySelector('.sheet-editor')`), 'Esc cancela');
    igual((await item(A)).location, GAVETA, 'nada gravado');
  });

  await teste('B6: célula bloqueada — Enter mostra o motivo; Qtd abre o ajuste de inventário', async () => {
    await clicar(celula(B, C.thickness)); await tecla('Enter');
    ok(await ate(`/plano de corte ativo/.test(document.querySelector('.sheet-notice')?.innerText||'')`), 'motivo do cadeado', await aviso());
    ok(!(await avaliar(`!!document.querySelector('.sheet-editor')`)), 'sem editor');
    await clicar(celula(A, C.quantity)); await tecla('Enter');
    ok(await ate(`/Ajuste de inventário/.test(document.querySelector('.sheet-modal')?.innerText||'')`), 'janela do ajuste');
    await clicar('.sheet-modal input[type="number"]'); await tecla('a', CTRL, ['selectAll']); await digitar('5');
    await clicar('.sheet-modal textarea'); await digitar('Inventário físico pelo navegador');
    await avaliar(`[...document.querySelectorAll('.sheet-modal button')].find(b=>b.innerText.includes('Salvar ajuste')).click()`);
    ok(await ate(`/Quantidade ajustada/.test(document.querySelector('.sheet-notice')?.innerText||'')`), 'ajuste salvo', await aviso());
    const a = await item(A); igual([a.quantity, a.reserved], [5, 0], 'quantidade no banco');
    igual((await linha("SELECT kind, reason FROM item_changes WHERE item_id=$1 AND field='quantity'", [A])), {kind: 'ajuste_quantidade', reason: 'Inventário físico pelo navegador'}, 'auditoria do ajuste');
  });

  await teste('B7: botão direito — histórico da célula e da chapa (somente leitura), também em célula bloqueada', async () => {
    await clicar(celula(A, C.location), {button: 'right'});
    ok(await ate(`!!document.querySelector('.sheet-menu')`), 'menu aberto');
    await avaliar(`[...document.querySelectorAll('.sheet-menu button')].find(b=>b.innerText.includes('desta célula')).click()`);
    ok(await ate(`/A-07/.test(document.querySelector('.sheet-modal')?.innerText||'') && document.querySelector('.sheet-modal')?.innerText.includes(${J(GAVETA)})`), 'histórico da gaveta: A-07 → ' + GAVETA, await janela());
    ok(/@estoquechapas\.invalid/.test(await janela()), 'usuário no histórico');
    ok(!(await avaliar(`!!document.querySelector('.sheet-modal input, .sheet-modal textarea, .sheet-modal select')`)), 'sem campos editáveis');
    await tecla('Escape'); ok(await ate(`!document.querySelector('.sheet-modal')`), 'Esc fecha');
    await clicar(celula(A, C.kg), {button: 'right'});
    ok(await ate(`!!document.querySelector('.sheet-menu')`), 'menu em célula bloqueada (Peso)');
    ok(await avaliar(`[...document.querySelectorAll('.sheet-menu button')].find(b=>b.innerText.includes('Editar célula'))?.disabled === true`), 'editar desabilitado');
    await avaliar(`[...document.querySelectorAll('.sheet-menu button')].find(b=>b.innerText.includes('completo da chapa')).click()`);
    ok(await ate(`/Movimentações/.test(document.querySelector('.sheet-modal')?.innerText||'') && /Entrada de/.test(document.querySelector('.sheet-modal')?.innerText||'')`), 'histórico completo com movimentações', await janela());
    ok(/Ajuste de inventário/.test(await janela()), 'edições da chapa no histórico completo');
    await tecla('Escape');
  });

  await teste('B8: Ctrl+C copia o intervalo no formato do Excel', async () => {
    await avaliar(`window.__copiado=null; document.addEventListener('copy', e => { window.__copiado = e.clipboardData.getData('text/plain'); }, {once: true})`);
    await clicar(celula(A, C.arrived)); await clicar(celula(A, C.thickness), {modifiers: SHIFT});
    await tecla('c', CTRL, ['copy']);
    const t = await ate(`window.__copiado`);
    igual(t?.split('\t').length, 3, 'uma linha, três colunas separadas por tabulação');
    ok(/05\/10\/2026\t/.test(t), 'data como na tela', t);
  });

  await teste('B9: Ctrl+V com prévia — válida salva tudo numa gravação; com erro não salva nada', async () => {
    const colar = (id, col, texto) => avaliar(`(()=>{const g=document.querySelector('.sheet-scroll'); const dt=new DataTransfer(); dt.setData('text/plain', ${J(texto)}); g.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true})); return true;})()`);
    await clicar(celula(A, C.characteristic));
    // Característica e a coluna seguinte (Nota fiscal, campo do lote de uma chapa só: sem confirmação).
    await colar(A, C.characteristic, `Colado 1\t${RUN}-A2`);
    ok(await ate(`/Prévia da colagem/.test(document.querySelector('.sheet-modal')?.innerText||'')`), 'prévia aberta');
    ok(/Válidas: 2/.test(await janela()), 'duas válidas', await janela());
    await avaliar(`[...document.querySelectorAll('.sheet-modal button')].find(b=>/Salvar 2/.test(b.innerText)).click()`);
    ok(await ate(`/2 alterações salvas/.test(document.querySelector('.sheet-notice')?.innerText||'')`), 'salvas numa gravação', await aviso());
    const a = await item(A), l = await linha('SELECT nf FROM lots WHERE id=$1', [a.lot_id]);
    igual([a.characteristic, l.nf], ['Colado 1', `${RUN}-A2`], 'banco (característica e nota)');
    // Duas linhas a partir da primeira da tela (sempre existe a segunda): uma válida e uma inválida.
    const [l1, l2] = await ordem();
    const g1 = (await item(l1)).location, g2 = (await item(l2)).location;
    await clicar(celula(l1, C.location));
    await colar(l1, C.location, 'C-01\nZZ');
    ok(await ate(`/Inválidas: 1/.test(document.querySelector('.sheet-modal')?.innerText||'')`), 'prévia com uma inválida', await janela());
    ok(await avaliar(`[...document.querySelectorAll('.sheet-modal button')].find(b=>/Salvar/.test(b.innerText)).disabled`), 'salvar desabilitado');
    await tecla('Escape');
    igual([(await item(l1)).location, (await item(l2)).location], [g1, g2], 'nada gravado (nem a célula válida)');
  });

  await teste('B10: campo do lote no retalho — confirmação lista chapa original e retalho; caixa obrigatória', async () => {
    await clicar(celula(R, C.nf)); await tecla('Enter'); await editorPronto(); await tecla('a', CTRL, ['selectAll']); await digitar(RUN + '-NF-NOVA'); await tecla('Enter');
    ok(await ate(`/Confirmar correção do lote/.test(document.querySelector('.sheet-modal')?.innerText||'')`), 'janela de confirmação do lote', await janela());
    ok(/chapa original/.test(await janela()) && /retalho/.test(await janela()), 'lista os dois registros');
    ok(await avaliar(`[...document.querySelectorAll('.sheet-modal button')].find(b=>/Confirmar e salvar/.test(b.innerText)).disabled`), 'confirmar bloqueado sem a caixa');
    await clicar('.sheet-modal .sheet-check input');
    await avaliar(`[...document.querySelectorAll('.sheet-modal button')].find(b=>/Confirmar e salvar/.test(b.innerText)).click()`);
    ok(await ate(`/salva/.test(document.querySelector('.sheet-notice')?.innerText||'')`), 'salvo', await aviso());
    igual((await linha('SELECT nf FROM lots WHERE id=(SELECT lot_id FROM items WHERE id=$1)', [P])).nf, RUN + '-NF-NOVA', 'nota do lote no banco');
    igual((await linha("SELECT count(*)::int n FROM item_changes WHERE field='nf' AND item_id IN ($1,$2)", [P, R])).n, 2, 'auditoria nos dois registros');
  });

  await teste('B11: gaveta acima de 2.000 kg — aviso na confirmação, gravação permitida', async () => {
    await clicar(celula(H, C.location)); await tecla('Enter'); await editorPronto(); await tecla('a', CTRL, ['selectAll']); await digitar('C-04'); await tecla('Enter');
    ok(await ate(`/acima do limite/.test(document.querySelector('.sheet-modal')?.innerText||'')`), 'aviso de peso', await janela());
    await avaliar(`[...document.querySelectorAll('.sheet-modal button')].find(b=>/Confirmar e salvar/.test(b.innerText)).click()`);
    ok(await ate(`/salva/.test(document.querySelector('.sheet-notice')?.innerText||'')`), 'salvo');
    igual((await item(H)).location, 'C-04', 'gravado mesmo acima do limite (aviso, não bloqueio)');
  });

  await teste('B12: correção administrativa pelo botão direito — chapa-mãe e retalho, com justificativa', async () => {
    await clicar(celula(P, C.thickness), {button: 'right'});
    ok(await ate(`[...document.querySelectorAll('.sheet-menu button')].some(b=>b.innerText.includes('Correção administrativa') && !b.disabled)`), 'menu com "Correção administrativa…" habilitada',
      await avaliar(`JSON.stringify({ativa: document.querySelector('td.sheet-active')?.dataset.cell, esperado: ${J(`${P}:${C.thickness}`)}, menu: [...document.querySelectorAll('.sheet-menu button')].map(b=>b.innerText.replace(/\\n/g,' / ')+(b.disabled?' [desab]':'')), modal: document.querySelector('.sheet-modal')?.innerText?.slice(0,80) ?? null, editor: !!document.querySelector('.sheet-editor')})`));
    await avaliar(`[...document.querySelectorAll('.sheet-menu button')].find(b=>b.innerText.includes('Correção administrativa')).click()`);
    ok(await ate(`/Registros que serão corrigidos \\(2\\)/.test(document.querySelector('.sheet-modal')?.innerText||'')`), 'prévia com 2 registros', await janela());
    const opcao = await avaliar(`[...document.querySelectorAll('.sheet-modal select option')].find(o=>o.textContent===${J(cat.esp2.toLocaleString('pt-BR'))})?.value`);
    ok(opcao, 'espessura nova na lista');
    await avaliar(`(()=>{const s=document.querySelector('.sheet-modal select'); const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; set.call(s, ${J(opcao)}); s.dispatchEvent(new Event('change',{bubbles:true})); return true;})()`);
    await clicar('.sheet-modal textarea'); await digitar('Certificado do fornecedor indica outra espessura');
    await clicar('.sheet-modal .sheet-check input');
    await avaliar(`[...document.querySelectorAll('.sheet-modal button')].find(b=>/Salvar correção/.test(b.innerText)).click()`);
    ok(await ate(`/Correção administrativa salva em 2/.test(document.querySelector('.sheet-notice')?.innerText||'')`), 'salva em 2 registros', await aviso());
    igual([Number((await item(P)).thickness), Number((await item(R)).thickness)], [cat.esp2, cat.esp2], 'mãe e retalho no banco');
  });

  await teste('B13: filtros e ordenação preservados — teclado no filtro não move a planilha; seleção segue a chapa', async () => {
    await clicar(celula(A, C.location));
    await clicar('button[aria-label="Filtrar coluna Gaveta"]');
    ok(await ate(`!!document.querySelector('.stock-filter-popover input')`), 'filtro aberto');
    await digitar(GAVETA); await tecla('ArrowDown'); await tecla('ArrowLeft');
    igual(await ativa(), `${A}:12`, 'setas no filtro não mexem na planilha');
    ok(await ate(`document.querySelectorAll('.sheet-grid tbody tr').length===1`), 'filtrado enquanto digita');
    await tecla('Escape'); ok(await ate(`!document.querySelector('.stock-filter-popover')`), 'Esc fecha o filtro');
    igual(await ativa(), `${A}:12`, 'seleção continua na mesma chapa');
    await clicar('button[aria-label="Filtrar coluna Gaveta"]'); await avaliar(`[...document.querySelectorAll('.stock-filter-popover button')].find(b=>b.innerText.includes('Limpar esta coluna')).click()`);
    await tecla('Escape');
    ok(await ate(`document.querySelectorAll('.sheet-grid tbody tr').length===5`), 'filtro limpo');
    await clicar('button[aria-label="Ordenar por Gaveta"]');
    igual(await ativa(), `${A}:12`, 'após ordenar, a seleção segue a mesma chapa');
  });

  await teste('B14: etiqueta (Etapa 4) — pendente na planilha e na ficha; sem quantidade; versão impressa; troca registrada', async () => {
    ok(await ate(`/Etiqueta: nova versão pendente/.test(document.querySelector(${J(celula(A, C.id))})?.innerText||'')`), 'aviso na coluna Código');
    await clicar(`button[aria-label="Abrir ficha do material ${A}"]`);
    ok(await ate(`/etiqueta física desta chapa está desatualizada/.test(document.body.innerText)`), 'aviso na ficha');
    await avaliar(`[...document.querySelectorAll('.modal button')].find(b=>b.innerText.trim()==='Etiqueta').click()`);
    ok(await ate(`/Etiqueta versão \\d/.test(document.querySelector('.print-label')?.innerText||'')`), 'versão na etiqueta impressa', await avaliar(`document.querySelector('.print-label')?.innerText`));
    const txt = await avaliar(`document.querySelector('.print-label').innerText`);
    ok(!/·\s*\d+\s+un\./.test(txt) && /kg\/un\./.test(txt), 'etiqueta sem a quantidade ("· 3 un."), com o peso por unidade', txt);
    ok(txt.includes(A), 'código de rastreio original');
    await avaliar(`[...document.querySelectorAll('.label-modal button')].find(b=>b.innerText.includes('Etiqueta física substituída')).click()`);
    ok(await ate(`/substituída em/.test(document.querySelector('.label-modal')?.innerText||'')`), 'troca registrada na tela');
    ok(dialogos.some(m => /foi trocada pela versão/.test(m)), 'pediu confirmação antes', dialogos);
    ok(await linha("SELECT 1 AS ok FROM events WHERE item_id=$1 AND type='label_replaced'", [A]), 'movimentação no banco');
  });

  await teste('B15: formulário de entrada (Etapa 4) sem "Data de utilização prevista"', async () => {
    await abrir(APP + '/');
    await ate(`!!document.querySelector('[data-usuario]')?.dataset.usuario`);
    await avaliar(`[...document.querySelectorAll('button')].find(b=>/Nova entrada|Registrar entrada|Entrada de material/i.test(b.innerText))?.click()`);
    ok(await ate(`!!document.querySelector('.modal')`), 'formulário aberto');
    ok(!(await avaliar(`/Data de utilização prevista/.test(document.querySelector('.modal').innerText)`)), 'campo removido');
  });

  await teste('B17: formulário de entrada — clicar fora não fecha; Esc/X/Cancelar pedem confirmação com dados não salvos', async () => {
    await abrir(APP + '/');
    await ate(`!!document.querySelector('[data-usuario]')?.dataset.usuario`);
    const abrirEntrada = async () => { await avaliar(`[...document.querySelectorAll('button')].find(b=>/Nova entrada/.test(b.innerText))?.click()`); return ate(`!!document.querySelector('.modal form')`); };
    ok(await abrirEntrada(), 'formulário aberto');
    // Sem nada preenchido: Esc fecha sem perguntar.
    const n0 = dialogos.length;
    // Foco num campo de texto sem alterar nada (o primeiro campo do formulário é a caixa "reentrada").
    await avaliar(`document.querySelector('.modal form input[type="text"], .modal form input:not([type])').focus()`); await tecla('Escape');
    ok(await ate(`!document.querySelector('.modal form')`), 'Esc fecha o formulário vazio');
    igual(dialogos.length, n0, 'sem confirmação quando não há dados');
    ok(await abrirEntrada(), 'reaberto');
    // Clique fora (no fundo escuro) não fecha.
    await cdp('Input.dispatchMouseEvent', {type: 'mousePressed', x: 8, y: 8, button: 'left', buttons: 1, clickCount: 1});
    await cdp('Input.dispatchMouseEvent', {type: 'mouseReleased', x: 8, y: 8, button: 'left', buttons: 0, clickCount: 1}); await espera(200);
    ok(await avaliar(`!!document.querySelector('.modal form')`), 'clicar fora não fecha');
    // Com dados: Esc pergunta; recusando, o formulário e o que foi digitado continuam.
    const campo = `.modal form input[type="text"], .modal form input:not([type])`;
    await clicar(campo); await digitar('DADO NAO SALVO');
    aceitarDialogo = false;
    await tecla('Escape'); await espera(300);
    ok(dialogos.length > n0 && /dados não salvos/.test(dialogos.at(-1)), 'Esc pediu confirmação', dialogos.at(-1));
    ok(await avaliar(`!!document.querySelector('.modal form')`), 'recusado: formulário continua aberto');
    ok(await avaliar(`[...document.querySelectorAll('.modal form input')].some(i=>i.value.includes('DADO NAO SALVO'))`), 'o que foi digitado continua');
    await avaliar(`[...document.querySelectorAll('.modal-footer button')].find(b=>b.innerText.trim()==='Cancelar').click()`); await espera(300);
    ok(await avaliar(`!!document.querySelector('.modal form')`) && /dados não salvos/.test(dialogos.at(-1)), 'Cancelar também pergunta (recusado: continua)');
    // Erro ao salvar não apaga o preenchido e não fecha.
    await avaliar(`document.querySelector('.modal form button[type="submit"]').click()`); await espera(300);
    ok(await avaliar(`!!document.querySelector('.modal form')`), 'Salvar com campos faltando: o navegador barra e nada fecha');
    // Envio forçado (sem a validação do navegador): o app mostra o erro e mantém o preenchido.
    await avaliar(`document.querySelector('.modal form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
    ok(await ate(`!!document.querySelector('.modal .alert.danger')`), 'erro do app mostrado', await avaliar(`document.querySelector('.modal')?.innerText.slice(0,300)`));
    ok(await avaliar(`!!document.querySelector('.modal form') && [...document.querySelectorAll('.modal form input')].some(i=>i.value.includes('DADO NAO SALVO'))`), 'erro não fecha nem apaga o preenchido');
    // X com confirmação aceita fecha.
    aceitarDialogo = true;
    await clicar('.modal .modal-head button[aria-label="Fechar"]');
    ok(await ate(`!document.querySelector('.modal form')`), 'X com confirmação aceita fecha');
  });

  await teste('B16: outra origem não grava edição (CSRF), e nada muda no banco', async () => {
    const antes = (await item(A)).characteristic;
    await abrir('http://localhost:3000/');
    const r = await avaliar(`fetch('http://127.0.0.1:3000/api/inventory',{method:'POST',headers:{'Content-Type':'application/json'},body:${J(J({action: 'edit_item', operationId: randomUUID(), changes: [{itemId: A, field: 'characteristic', expected: antes, value: 'CSRF'}]}))}}).then(r=>r.status,()=> 'bloqueado')`);
    ok(r !== 200, 'recusado', r);
    igual((await item(A)).characteristic, antes, 'nada gravado');
  });
} finally {
  try { ws.close(); } catch {}
  edge.kill(); await bd.end();
}
const res = resultadosDosTestes(), f = res.filter(r => r.falha), total = res.reduce((a, r) => a + r.verificacoes, 0);
writeFileSync(path.join(SAIDA, 'relatorio-navegador-planilha.json'), JSON.stringify({run: RUN, testes: res}, null, 2));
console.log(`\nPlanilha no navegador (Etapas 3 e 4): ${res.length - f.length}/${res.length} testes aprovados, ${total} verificações. Marca: ${RUN}`);
process.exitCode = f.length ? 1 : 0;
