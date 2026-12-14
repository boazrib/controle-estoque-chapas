// Diagnóstico por HTTP (banco descartável): node testes/sonda-http.mjs <a|b|c|d>
//  a = corte duplo simultâneo; b = 8 reservas simultâneas para 3 chapas; c = mesmo operationId 3×; d = 2 GETs + 1 POST simultâneos
import { randomUUID } from 'node:crypto';
const BASE = 'http://127.0.0.1:3000';
const get = async () => (await fetch(BASE + '/api/inventory')).json();
const post = async (action, c = {}, operationId = 'sonda-' + randomUUID()) => {
  const r = await fetch(BASE + '/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ ...c, action, operationId }) });
  return { status: r.status, corpo: await r.json().catch(() => null) };
};
const s = await get();
const cat = { clientId: 'CLIENT_EMPRESA', materialId: 'MAT_CARBON', alloyId: s.alloys.find(a => a.material_id === 'MAT_CARBON').id, thicknessId: s.thicknesses[0].id };
const entrada = async (q) => (await post('entry', { ...cat, nf: 'SONDA-' + Date.now(), nfItem: '1', report: 'S', arrived: '2026-10-25', location: 'A-12', destination: 'store', quantity: q, width: 500, height: 500, points: [] })).corpo.itemId;
const cen = process.argv[2];
if (cen === 'a') {
  const id = await entrada(1); await post('reserve', { itemId: id, quantity: 1, plan: 'SONDA-A', destination: 'store' });
  const R = (await get()).reservations.find(r => r.plan === 'SONDA-A');
  console.log(JSON.stringify((await Promise.all([post('cut', { reservationId: R.id, confirmedBy: 'A' }), post('cut', { reservationId: R.id, confirmedBy: 'B' })])).map(r => r.status + ' ' + (r.corpo?.error ?? ''))));
} else if (cen === 'b') {
  const id = await entrada(3);
  console.log(JSON.stringify((await Promise.all(Array.from({ length: 8 }, (_, k) => post('reserve', { itemId: id, quantity: 1, plan: 'SONDA-B' + k, destination: 'store' })))).map(r => r.status + ' ' + (r.corpo?.error ?? ''))));
} else if (cen === 'c') {
  const id = await entrada(3), op = 'sonda-mesmo-' + randomUUID();
  console.log(JSON.stringify((await Promise.all([0, 1, 2].map(() => post('reserve', { itemId: id, quantity: 1, plan: 'SONDA-C', destination: 'store' }, op)))).map(r => r.status + ' ' + JSON.stringify(r.corpo))));
} else if (cen === 'd') {
  const id = await entrada(3);
  console.log(JSON.stringify((await Promise.all([get().then(() => 'GET ok'), post('reserve', { itemId: id, quantity: 1, plan: 'SONDA-D', destination: 'store' }).then(r => r.status), get().then(() => 'GET ok')]))));
}
await new Promise(r => setTimeout(r, 1500));
