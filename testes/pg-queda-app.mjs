// Consistência quando o PROCESSO DO APP morre no meio de gravações (reciclagem do IIS, falha, "matar processo"):
// dispara muitas operações simultâneas pela API, encerra o servidor À FORÇA no meio delas, sobe de novo e exige
// que nada tenha ficado gravado pela metade (invariantes + auditoria de integridade do PostgreSQL).
// GRAVA no banco descartável: só aceita DATABASE_URL de estoque_chapas_e2e_teste. Usa a porta 3000 (identidade do teste
// local); recusa rodar se ela estiver ocupada. Uso: node --import ./testes/resolver-ts.mjs testes/pg-queda-app.mjs
import {spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import {RAIZ, invariantes, ok, igual, teste, resultadosDosTestes} from './apoio.mjs';

const URL_BD = process.env.DATABASE_URL ?? '';
if (!/\/estoque_chapas_e2e_teste(\?|$)/.test(URL_BD)) throw Error('Recusado: DATABASE_URL precisa apontar para o banco descartável estoque_chapas_e2e_teste.');
const livre = await new Promise(r => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(3000, '127.0.0.1', () => s.close(() => r(true))); });
if (!livre) throw Error('Porta 3000 ocupada: encerre o app antes (o teste precisa subir e derrubar o seu próprio servidor).');
const BASE = 'http://127.0.0.1:3000', espera = ms => new Promise(r => setTimeout(r, ms));

function subir() {
  const p = spawn(process.execPath, [path.join(RAIZ, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-H', '127.0.0.1', '-p', '3000'],
    {cwd: RAIZ, env: {...process.env, ESTOQUE_CHAPAS_BIND: '127.0.0.1', ESTOQUE_CHAPAS_DB: 'postgres', NEXT_TELEMETRY_DISABLED: '1'}, stdio: 'ignore', windowsHide: true});
  return p;
}
async function pronto() { for (let t = 0; t < 120; t++) { try { const r = await fetch(BASE + '/api/inventory'); if (r.status === 200) return true; } catch {} await espera(250); } return false; }
const derrubar = (p) => spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], {windowsHide: true});
const get = async () => (await fetch(BASE + '/api/inventory')).json();
const post = (action, c = {}) => fetch(BASE + '/api/inventory', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: BASE},
  body: JSON.stringify({...c, action, operationId: 'queda-app-' + randomUUID()})}).then(r => r.status, () => 'interrompida');

let srv = subir();
try {
  await teste('Q1: app sobe e o banco começa íntegro', async () => {
    ok(await pronto(), 'app respondeu'); igual(invariantes(await get()), [], 'invariantes iniciais');
  });
  let resumo;
  await teste('Q2: app derrubado À FORÇA no meio de 60 operações simultâneas — nada fica pela metade', async () => {
    let s = await get();
    const cat = {clientId: s.clients.find(c => c.active).id, materialId: 'MAT_CARBON', alloyId: s.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id, thicknessId: s.thicknesses.find(t => t.active).id};
    const nf = 'QUEDA-' + Date.now();
    // Base: 4 entradas com reservas para alimentar cortes concorrentes.
    for (let k = 0; k < 4; k++) igual(await post('entry', {...cat, nf: `${nf}-${k}`, nfItem: '1', report: 'QUEDA', arrived: '2026-10-25', location: 'C-04', destination: 'store', quantity: 6, width: 400, height: 300, points: []}), 200, 'entrada base');
    s = await get(); const itens = s.items.filter(i => s.lots.find(l => l.id === i.lot_id)?.nf.startsWith(nf));
    for (const it of itens) for (let j = 0; j < 3; j++) igual(await post('reserve', {itemId: it.id, quantity: 1, plan: `${nf}-P-${it.id.slice(0, 4)}-${j}`, destination: 'store', expected: true}), 200, 'reserva base');
    s = await get(); const reservas = s.reservations.filter(r => r.plan.startsWith(nf) && r.status === 'reserved');
    const eventosAntes = s.events.length;
    // Rajada: cortes, cancelamentos, novas reservas e entradas ao mesmo tempo; o processo cai no meio.
    const rajada = [
      ...reservas.slice(0, 6).map(r => post('cut', {reservationId: r.id, confirmedBy: 'Queda'})),
      ...reservas.slice(6).map(r => post('cancel_reservation', {reservationId: r.id})),
      ...itens.flatMap(it => [0, 1, 2].map(j => post('reserve', {itemId: it.id, quantity: 1, plan: `${nf}-R-${j}`, destination: 'store'}))),
      ...Array.from({length: 36}, (_, k) => post('entry', {...cat, nf: `${nf}-E-${k}`, nfItem: '1', report: 'QUEDA', arrived: '2026-10-25', location: 'C-03', destination: 'store', quantity: 1, width: 100, height: 100, points: []})),
    ];
    // Derruba quando parte da rajada já foi confirmada e o resto ainda está em andamento (o caso que importa).
    let feitas = 0; rajada.forEach(p => p.then(() => feitas++));
    for (let t = 0; t < 200 && feitas < 12; t++) await espera(10);
    derrubar(srv);
    const status = await Promise.all(rajada);
    resumo = {total: status.length, ok200: status.filter(x => x === 200).length, interrompidas: status.filter(x => x === 'interrompida').length, outras: status.filter(x => x !== 200 && x !== 'interrompida').length};
    ok(resumo.interrompidas > 0 && resumo.ok200 > 0, 'o processo caiu NO MEIO da rajada (parte confirmada, parte interrompida)', resumo);
    srv = subir(); ok(await pronto(), 'app voltou');
    s = await get();
    igual(invariantes(s), [], 'invariantes depois da queda');
    ok(s.events.length >= eventosAntes + resumo.ok200, 'toda operação confirmada (200) está no histórico', {antes: eventosAntes, agora: s.events.length, ...resumo});
    console.log('       rajada: ' + JSON.stringify(resumo));
  });
  await teste('Q3: auditoria de integridade do PostgreSQL depois da queda: nenhuma violação', async () => {
    const r = spawnSync(process.execPath, [path.join(RAIZ, 'scripts', 'pg', 'auditoria-integridade.mjs')], {cwd: RAIZ, env: process.env, encoding: 'utf8'});
    igual(r.status, 0, 'auditoria: código 0 ' + (r.stdout + r.stderr).split('\n').filter(l => /VIOLA|viola/.test(l)).slice(0, 5).join(' | '));
    ok(/Nenhuma violação/.test(r.stdout), 'nenhuma violação');
  });
  await teste('Q4: depois da recuperação o app continua gravando normalmente', async () => {
    const s = await get();
    igual(await post('catalog_save', {entity: 'client', name: 'POS-QUEDA-' + Date.now(), owner: 'client'}), 200, 'gravação após a queda');
  });
} finally { derrubar(srv); }
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nQueda do processo do app: ${res.length - f.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações.`);
process.exitCode = f.length ? 1 : 0;
