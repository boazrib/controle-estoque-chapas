// E2E por HTTP: o PostgreSQL de DESENVOLVIMENTO (.pg-dev, porta 55432) cai e volta com o app no ar.
// Confere: GET 503 e POST 400 com mensagem amigável (sem detalhes internos), nada gravado durante a queda,
// e recuperação automática do pool quando o banco volta. Desliga/liga SÓ o cluster .pg-dev deste projeto
// (ou o cluster isolado de ESTOQUE_CHAPAS_TESTE_PGDEV / ESTOQUE_CHAPAS_TESTE_PG_PORTA; ver testes\apoio.mjs).
// Uso (app ligado em 127.0.0.1:3000 apontando para estoque_chapas_e2e_teste):
//   node --import ./testes/resolver-ts.mjs testes/e2e-queda-banco.mjs
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { PGDEV, PG_BIN, PG_PORTA, invariantes, ok, igual, teste, resultadosDosTestes } from './apoio.mjs';

const BASE = 'http://127.0.0.1:3000';
const CTL = path.join(PG_BIN, 'pg_ctl.exe'), DATA = path.join(PGDEV, 'data');
// stdio 'ignore': no Windows o postgres iniciado pelo pg_ctl herda os pipes e nunca os fecha (execFileSync travaria).
const pgctl = (...a) => execFileSync(CTL, ['-D', DATA, ...a], { stdio: 'ignore' });
const get = async () => { const r = await fetch(BASE + '/api/inventory', { cache: 'no-store' }); return { status: r.status, corpo: await r.json().catch(() => null) }; };
const post = async (action, campos) => {
  const r = await fetch(BASE + '/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ ...campos, action, operationId: 'queda-' + randomUUID() }) });
  return { status: r.status, corpo: await r.json().catch(() => null) };
};
const AMIGAVEL = /^Falha de comunicação com o banco de dados/;
const entradaDe = (cat, nf) => ({ ...cat, nf, nfItem: '1', report: 'QUEDA', arrived: '2026-10-25', location: 'A-13', destination: 'store', quantity: 1, width: 100, height: 100, points: [] });

const s0 = await get();
if (s0.status !== 200) throw Error('app não respondeu 200 antes do teste: ' + s0.status);
const cat = { clientId: 'CLIENT_EMPRESA', materialId: 'MAT_CARBON', alloyId: s0.corpo.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id, thicknessId: s0.corpo.thicknesses.find(t => t.active).id };
const lotes0 = s0.corpo.lots.length;
let desligado = false;
try {
  await teste('Queda: banco desligado → GET 503 e POST 400 com mensagem amigável', async () => {
    pgctl('-m', 'fast', '-w', 'stop'); desligado = true;
    const g = await get();
    igual(g.status, 503, 'GET 503');
    ok(AMIGAVEL.test(g.corpo?.error ?? ''), 'GET com mensagem amigável', g.corpo);
    ok(!new RegExp(`127\\.0\\.0\\.1|${PG_PORTA}|ECONN`).test(JSON.stringify(g.corpo)), 'sem endereço/porta/código interno na resposta', g.corpo);
    const p = await post('entry', entradaDe(cat, 'QUEDA-DURANTE'));
    igual(p.status, 400, 'POST 400');
    ok(AMIGAVEL.test(p.corpo?.error ?? ''), 'POST com mensagem amigável', p.corpo);
  });
} finally {
  if (desligado) pgctl('-l', path.join(PGDEV, 'pg_ctl.log'), '-w', '-t', '60', 'start');
}
await teste('Queda: banco religado → app se recupera sozinho e nada da queda foi gravado', async () => {
  let g; for (let t = 0; t < 40 && (g = await get()).status !== 200; t++) await new Promise(r => setTimeout(r, 250));
  igual(g.status, 200, 'GET volta a 200 sem reiniciar o app');
  ok(!g.corpo.lots.some(l => l.nf === 'QUEDA-DURANTE'), 'a entrada tentada durante a queda não existe');
  igual(g.corpo.lots.length, lotes0, 'mesma quantidade de lotes de antes');
  const p = await post('entry', entradaDe(cat, 'QUEDA-DEPOIS'));
  igual(p.status, 200, 'POST depois da volta: 200');
  const s = (await get()).corpo;
  igual(s.lots.length, lotes0 + 1, '1 lote novo');
  igual(invariantes(s), [], 'invariantes');
});
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nQueda do banco: ${res.length - f.length}/${res.length} testes aprovados.`);
process.exitCode = f.length ? 1 : 0;
