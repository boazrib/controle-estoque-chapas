// Teste ponta a ponta por HTTP contra o app (next start em 127.0.0.1:3000) — usa a mesma rota do navegador.
// Uso: node --import ./testes/resolver-ts.mjs testes/e2e-http.mjs <contagem-esperada-de-lotes-no-inicio>
// GRAVA no banco para onde o servidor aponta: rodar SOMENTE com o servidor ligado a um banco descartável.
import { randomUUID } from 'node:crypto';
import { invariantes, ok, igual, teste, resultadosDosTestes, pesoFisico } from './apoio.mjs';
import { unitWeight } from '../app/core.ts';

const BASE = 'http://127.0.0.1:3000', lotesIniciais = Number(process.argv[2]);
const get = async () => { const r = await fetch(BASE + '/api/inventory', { cache: 'no-store' }); ok(r.status === 200, 'GET 200', r.status); return r.json(); };
async function post(action, campos = {}, operationId = 'e2e-' + randomUUID(), origin = BASE) {
  const r = await fetch(BASE + '/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ ...campos, action, operationId }) });
  const corpo = await r.json().catch(() => null);
  ok(r.status < 500, `POST ${action} sem erro de servidor`, `${r.status} ${JSON.stringify(corpo)}`);
  return { status: r.status, corpo };
}
const item = (s, id) => s.items.find(i => i.id === id);
let cat;
// E2E_ETAPAS=n executa só as n primeiras etapas (diagnóstico).
const LIMITE = Number(process.env.E2E_ETAPAS || 99); let etapas = 0;
const etapa = async (nome, fn) => { if (++etapas <= LIMITE) await teste(nome, fn); };

await etapa('E2E: leitura inicial vem do banco esperado', async () => {
  const s = await get();
  igual(s.lots.length, lotesIniciais, 'quantidade de lotes inicial (identifica o banco)');
  igual(invariantes(s), [], 'invariantes no início');
  cat = { clientId: 'CLIENT_EMPRESA', materialId: 'MAT_CARBON', alloyId: s.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id, thicknessId: s.thicknesses.find(t => t.active).id };
});
await etapa('E2E: origem inválida é recusada (403) e nada é gravado', async () => {
  const antes = (await get()).events.length;
  const r = await post('entry', {}, undefined, 'http://evil.example');
  igual(r.status, 403, 'status 403');
  igual((await get()).events.length, antes, 'nenhum evento novo');
});
let itemId, unit;
await etapa('E2E: entrada → reserva → OP → cancelamento → reserva → corte → reentrada', async () => {
  const e = await post('entry', { ...cat, nf: 'E2E-' + Date.now(), nfItem: '1', report: 'E2E', arrived: '2026-10-25', location: 'A-10', destination: 'store', quantity: 6, width: 1200, height: 1000, points: [] });
  igual(e.status, 200, 'entrada 200'); itemId = e.corpo.itemId;
  const s0 = await get(); unit = unitWeight(item(s0, itemId));
  igual((await post('reserve', { itemId, quantity: 2, plan: 'E2E-P1', destination: 'store', productionOrders: 'OP-E2E' })).status, 200, 'reserva 200');
  const R1 = (await get()).reservations.find(r => r.plan === 'E2E-P1');
  igual((await post('edit_reservation', { reservationId: R1.id, productionOrders: 'OP-E2E, OP-E2E-2' })).status, 200, 'edição de OP 200');
  igual((await post('cancel_reservation', { reservationId: R1.id })).status, 200, 'cancelamento 200');
  igual([item(await get(), itemId).quantity, item(await get(), itemId).reserved], [6, 0], 'disponibilidade devolvida');
  igual((await post('reserve', { itemId, quantity: 4, plan: 'E2E-P2', destination: 'store', expected: true })).status, 200, 'reserva 2 200');
  const R2 = (await get()).reservations.find(r => r.plan === 'E2E-P2');
  const excesso = await post('reserve', { itemId, quantity: 3, plan: 'E2E-X', destination: 'store' });
  ok(excesso.status === 400 && /Saldo indispon/.test(excesso.corpo.error), 'excesso recusado com mensagem', excesso.corpo);
  igual((await post('cut', { reservationId: R2.id, confirmedBy: 'Conferente E2E' })).status, 200, 'corte 200');
  const s1 = await get();
  igual([item(s1, itemId).quantity, item(s1, itemId).reserved], [2, 0], 'corte consumiu 4');
  ok(Math.abs(pesoFisico(s0) - pesoFisico(s1) - 4 * unit) < 1e-6, 'peso físico −4 × unitário');
  const rr = await post('receive_return', { returnId: R2.id, quantity: 2, width: 600, height: 500, location: 'A-11', destination: 'store' });
  igual(rr.status, 200, 'reentrada 200');
  const sobra = item(await get(), rr.corpo.itemId);
  igual([sobra.parent_id, sobra.return_id, sobra.lot_id], [itemId, R2.id, item(s1, itemId).lot_id], 'retalho rastreável');
  igual(invariantes(await get()), [], 'invariantes');
});
await etapa('E2E: concorrência por HTTP (corte duplo 5×, sobre-reserva, mesmo operationId)', async () => {
  const e = await post('entry', { ...cat, nf: 'E2E-C-' + Date.now(), nfItem: '1', report: 'E2E', arrived: '2026-10-25', location: 'A-12', destination: 'store', quantity: 5, width: 500, height: 500, points: [] });
  const id = e.corpo.itemId;
  for (let k = 1; k <= 5; k++) {
    await post('reserve', { itemId: id, quantity: 1, plan: `E2E-C1-${k}`, destination: 'store' });
    const R = (await get()).reservations.find(r => r.plan === `E2E-C1-${k}`);
    const rs = await Promise.all([post('cut', { reservationId: R.id, confirmedBy: 'A' }), post('cut', { reservationId: R.id, confirmedBy: 'B' })]);
    igual(rs.map(r => r.status).sort(), [200, 400], `corte duplo #${k}: 1×200 e 1×400`);
  }
  igual(item(await get(), id).quantity, 0, '5 cortes, físico 0');
  const e2 = await post('entry', { ...cat, nf: 'E2E-C4-' + Date.now(), nfItem: '1', report: 'E2E', arrived: '2026-10-25', location: 'A-12', destination: 'store', quantity: 3, width: 500, height: 500, points: [] });
  const rs = await Promise.all(Array.from({ length: 8 }, (_, k) => post('reserve', { itemId: e2.corpo.itemId, quantity: 1, plan: `E2E-C4-${k}`, destination: 'store' })));
  igual(rs.filter(r => r.status === 200).length, 3, 'exatamente 3 reservas aceitas para 3 chapas');
  igual(item(await get(), e2.corpo.itemId).reserved, 3, 'reserved = 3');
  // Plano único por execução: o banco descartável acumula as execuções anteriores (com 'E2E-C5' fixo, a 2ª execução
  // contava também a reserva da 1ª e falhava sem defeito no app).
  const mesmo = 'e2e-mesmo-' + randomUUID(), planoC5 = 'E2E-C5-' + mesmo.slice(-12);
  const r3 = await Promise.all([0, 1, 2].map(() => post('reserve', { itemId: id === e2.corpo.itemId ? id : itemId, quantity: 1, plan: planoC5, destination: 'store' }, mesmo)));
  igual((await get()).reservations.filter(r => r.plan === planoC5).length, 1, 'mesmo operationId: 1 reserva');
  ok(r3.every(r => r.status === 200 || r.status === 400), 'respostas 200/400');
  igual(invariantes(await get()), [], 'invariantes finais');
});
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nE2E: ${res.length - f.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações.`);
process.exitCode = f.length ? 1 : 0;
