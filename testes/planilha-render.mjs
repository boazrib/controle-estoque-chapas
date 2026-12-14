// Etapa 3 — renderização da planilha do estoque (app/stock-desktop.tsx) sem navegador: o componente é empacotado com
// esbuild e renderizado no Node (react-dom/server) com dados de exemplo. Confere que a tela monta sem erro, a ordem das
// colunas, os atributos da grade (células, cadeados) e a data de utilização. Teclado e mouse: teste no navegador (Etapa 5).
// Uso: node --import ./testes/resolver-ts.mjs testes/planilha-render.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { RAIZ, SAIDA, igual, ok, resultadosDosTestes, teste } from './apoio.mjs';

mkdirSync(SAIDA, { recursive: true });
const saida = path.join(SAIDA, 'planilha-ssr.cjs');
await esbuild.build({
  stdin: { contents: "import {createElement} from 'react'; import {renderToString} from 'react-dom/server'; import StockDesktop from './stock-desktop';\n"
    + 'export const render = (props) => renderToString(createElement(StockDesktop, props));', resolveDir: path.join(RAIZ, 'app'), loader: 'tsx' },
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', outfile: saida, logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"' },
});
const { render } = createRequire(import.meta.url)(saida);

const lot = (id, extra = {}) => ({ id, client: 'Cliente Render', owner: 'client', nf: 'NF-' + id, nf_item: '1', report: 'REL', arrived: '2026-10-20', initial_qty: 3, created: '2026-10-20T10:00:00Z', ...extra });
const item = (id, lot_id, extra = {}) => ({ id, lot_id, parent_id: null, return_id: null, kind: 'sheet', material: 'Aço carbono', alloy: 'SAE 1020', thickness: 3,
  width: 1000, height: 2000, area: 2e6, points: '[]', quantity: 3, reserved: 0, location: 'A-01', destination: 'store', status: 'stored', created: '2026-10-20T10:00:00Z',
  density: 7.88, characteristic: '', usage_date: null, ...extra });
const items = [
  item('LIVRE00001', 'L1'),
  item('RESERVA001', 'L2', { reserved: 1, location: 'A-02' }),
  item('MAE0000001', 'L3', { quantity: 2, location: 'A-03' }),
  item('RETALHO001', 'L3', { kind: 'remnant', parent_id: 'MAE0000001', return_id: 'RET1', width: 500, height: 400, area: 2e5, quantity: 1, location: 'B-02', created: '2026-10-22T10:00:00Z' }),
  item('GRAVADA001', 'L4', { usage_date: '2026-10-25', quantity: 1 }),
  item('CONSUMIDA1', 'L4', { usage_date: '2026-10-25', quantity: 0 }),
];
const lots = Object.fromEntries(['L1', 'L2', 'L3', 'L4'].map(id => [id, lot(id)]));
const reservations = [
  { id: 'R-ATIVA', item_id: 'RESERVA001', plan: 'PLANO-A', production_orders: 'OP 1', quantity: 1, expected: 0, destination: 'store', status: 'reserved', created: '2026-10-21T10:00:00Z', cut_at: null },
  { id: 'R-CORTE', item_id: 'MAE0000001', plan: 'PLANO-C', production_orders: '', quantity: 1, expected: 1, destination: 'store', status: 'cut', created: '2026-10-21T10:00:00Z', cut_at: '2026-10-22T02:30:00Z', confirmed_by: 'X' },
];
const returns = [{ id: 'RET1', reservation_id: 'R-CORTE', item_id: 'MAE0000001', destination: 'store', status: 'received', due: '2026-10-23', created: '2026-10-22T02:30:00Z' }];
const catalogs = { clients: [{ id: 'C1', name: 'Cliente Render', owner: 'client', active: 1 }], materials: [{ id: 'M1', name: 'Aço carbono', density: 7.88, active: 1 }],
  alloys: [{ id: 'A1', material_id: 'M1', name: 'SAE 1020', active: 1 }], thicknesses: [{ id: 'T1', value: 3, active: 1 }] };
const props = { items, lots, reservations, returns, catalogs, onOpen: () => {}, onEntry: () => {}, onChanged: () => {} };

let html = '';
await teste('Render: a planilha monta sem erro com dados de exemplo', async () => {
  html = render(props);
  ok(html.length > 1000 && html.includes('role="grid"'), 'grade renderizada');
});
await teste('Render: cabeçalhos na ordem da fábrica, com "Gaveta"', async () => {
  const titulos = [...html.matchAll(/aria-label="Ordenar por ([^"]+)"/g)].map(m => m[1]);
  igual(titulos.slice(0, 14), ['Data', 'Cliente / proprietário', 'Esp. mm', 'Comp. mm', 'Larg. mm', 'Qtd.', 'Peso kg', 'Material', 'Liga', 'Característica',
    'Nota fiscal', 'Nº relatório de entrada', 'Gaveta', 'Data de utilização'], '14 colunas da fábrica');
  igual(titulos.length, 19, '19 colunas (14 + Tipo, Status, Plano, OP, Código)');
  ok(html.includes('aria-label="Filtrar coluna Gaveta"'), 'filtro por coluna preservado');
});
await teste('Render: células identificadas pelo código da chapa e cadeados nas células certas', async () => {
  const celula = (id, col) => new RegExp(`<td[^>]*data-cell="${id}:${col}"[^>]*>`).exec(html)?.[0] ?? '';
  igual((html.match(/role="gridcell"/g) ?? []).length, 5 * 19, '5 chapas ativas × 19 colunas');
  ok(!html.includes('data-cell="CONSUMIDA1:'), 'consumida oculta por padrão (como antes)');
  ok(/aria-readonly="false"/.test(celula('LIVRE00001', 12)) && /sheet-editable/.test(celula('LIVRE00001', 12)), 'gaveta da chapa livre: editável');
  ok(/aria-readonly="true"/.test(celula('RESERVA001', 2)) && /plano de corte ativo/.test(celula('RESERVA001', 2)), 'espessura com plano ativo: cadeado com o motivo');
  ok(/aria-readonly="false"/.test(celula('RESERVA001', 9)), 'característica com plano ativo: editável');
  ok(/corte confirmado/.test(celula('MAE0000001', 3)), 'comprimento da chapa cortada: cadeado');
  ok(/Retalho/.test(celula('RETALHO001', 7)), 'material do retalho: cadeado');
  ok(/aria-readonly="true"/.test(celula('LIVRE00001', 5)) && /ajuste de inventário/.test(celula('LIVRE00001', 5)), 'Qtd: ajuste de inventário');
  ok(/imutável/.test(celula('LIVRE00001', 18)), 'Código: imutável');
});
await teste('Render: data de utilização — gravada, pelo registro do corte (antigo) e em branco', async () => {
  const conteudo = (id, col) => new RegExp(`data-cell="${id}:${col}"[^>]*>(.*?)</td>`).exec(html)?.[1] ?? '';
  ok(/21\/10\/2026/.test(conteudo('MAE0000001', 13)) && /pelo registro do corte/.test(conteudo('MAE0000001', 13)), 'corte antigo: data da confirmação (Brasília) com a origem indicada', conteudo('MAE0000001', 13));
  ok(/—/.test(conteudo('LIVRE00001', 13)), 'sem corte: em branco');
  ok(/25\/10\/2026/.test(conteudo('GRAVADA001', 13)) && !/pelo registro/.test(conteudo('GRAVADA001', 13)), 'gravada pelo corte');
});

const res = resultadosDosTestes(), falhas = res.filter(r => r.falha), total = res.reduce((a, r) => a + r.verificacoes, 0);
writeFileSync(path.join(SAIDA, 'relatorio-planilha-render.json'), JSON.stringify({ quando: new Date().toISOString(), testes: res }, null, 2));
console.log(`\nPlanilha (Etapa 3) — renderização: ${res.length - falhas.length}/${res.length} testes aprovados, ${total} verificações.`);
process.exitCode = falhas.length ? 1 : 0;
