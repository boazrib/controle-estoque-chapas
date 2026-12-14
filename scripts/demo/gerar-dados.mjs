// Estoque de Chapas — gera o banco SQLite de DEMONSTRAÇÃO com dados 100% FICTÍCIOS, aplicando as migrações do projeto e
// executando cada operação pelas MESMAS regras de negócio do sistema (applyOperation de app/api/inventory/service.ts).
// Nada é inserido "por fora": se uma regra recusar, a geração para. No fim confere as invariantes (testes/apoio.mjs),
// o padrão de gavetas e o limite de peso por gaveta.
// Uso (na raiz do projeto): node --import ./testes/resolver-ts.mjs scripts/demo/gerar-dados.mjs <arquivo-de-saída.sqlite> [--vazio]
//   --vazio: banco INICIAL do pacote de apresentação — mesma estrutura, NENHUM registro (nem os cadastros-base das
//            migrações): clientes, materiais, ligas, espessuras e todas as operações são feitos ao vivo.
//   sem --vazio: banco FICTÍCIO completo, só para o ambiente de testes (nunca vai no ZIP).
import {DatabaseSync} from 'node:sqlite';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {sqliteDatabaseForTests} from '../../lib/db/index.ts';
import {applyOperation, readInventory} from '../../app/api/inventory/service.ts';
import {parseDrawer, unitWeight, drawerKey, DRAWER_LIMIT_KG, EXAMPLE} from '../../app/core.ts';
import {invariantes} from '../../testes/apoio.mjs';

const RAIZ = fileURLToPath(new URL('../..', import.meta.url));
const saida = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !saida.toLowerCase().endsWith('.sqlite')) throw Error('Informe o arquivo de saída (.sqlite).');
if (existsSync(saida)) throw Error('Recusado: o arquivo de saída já existe: ' + saida);
for (const proibido of ['estoque-chapas-demo', '\\dados-teste\\', '\\.pg-dev\\', '\\backups']) if (saida.toLowerCase().includes(proibido)) throw Error('Recusado: caminho proibido: ' + saida);

// 1. Estrutura: as mesmas migrações do SQLite do projeto (drizzle/0000..0004), na ordem do diário.
const conn = new DatabaseSync(saida, {enableForeignKeyConstraints: true, timeout: 5000});
const diario = JSON.parse(readFileSync(path.join(RAIZ, 'drizzle', 'meta', '_journal.json'), 'utf8'));
for (const m of diario.entries) {
  const sql = readFileSync(path.join(RAIZ, 'drizzle', m.tag + '.sql'), 'utf8');
  for (const cmd of sql.split('--> statement-breakpoint')) if (cmd.trim()) conn.exec(cmd);
}
const d = sqliteDatabaseForTests(conn);
const TABELAS = ['events', 'returns', 'reservations', 'items', 'lots', 'catalog_alloys', 'catalog_materials', 'catalog_clients', 'catalog_thicknesses'];
if (process.argv.includes('--vazio')) {
  // Só os cadastros-base que as migrações inserem (a própria empresa, 5 materiais, SAE 1020, 3 mm) saem; nada mais existe.
  conn.exec('BEGIN'); for (const t of TABELAS) conn.exec(`DELETE FROM ${t}`); conn.exec('COMMIT');
  const cont = Object.fromEntries(TABELAS.map(t => [t, conn.prepare(`SELECT count(*) AS n FROM ${t}`).get().n]));
  if (Object.values(cont).some(n => n !== 0)) throw Error('banco inicial não ficou vazio: ' + JSON.stringify(cont));
  if (Object.values(conn.prepare('PRAGMA integrity_check').get())[0] !== 'ok') throw Error('integrity_check falhou');
  conn.exec('PRAGMA journal_mode=DELETE'); conn.exec('VACUUM'); conn.close();
  console.log(JSON.stringify({arquivo: saida, vazio: true, contagens: cont}, null, 1));
  process.exit(0);
}
const USUARIO = {userId: 'carga-demonstracao', email: 'Carga de demonstração (dados fictícios)'};
const op = async (action, campos = {}) => applyOperation(d, USUARIO, {...campos, action, operationId: 'demo-' + randomUUID()});
const estado = () => readInventory(d);
const gaveta = (g) => { const p = parseDrawer(g); if ('error' in p) throw Error(p.error); return p.code; };

// 2. Cadastros fictícios (o proprietário "Empresa (material próprio)" e os materiais-base vêm da própria migração).
const cad = async (entity, campos) => { await op('catalog_save', {entity, ...campos}); };
for (const nome of ['Metalúrgica Horizonte (fictícia)', 'Indústria Vale Azul (fictícia)', 'Caldeiraria Ponte Nova (fictícia)', 'Máquinas Serra Clara (fictícia)'])
  await cad('client', {name: nome, owner: 'client'});
await cad('alloy', {name: 'ASTM A36', materialId: 'MAT_CARBON'});
await cad('alloy', {name: 'AISI 304', materialId: 'MAT_INOX'});
await cad('alloy', {name: 'AA 5052', materialId: 'MAT_ALUMINUM'});
for (const v of [2, 4.75, 6.35, 9.5]) await cad('thickness', {value: v});
// Um cadastro inativo, para mostrar que inativos ficam guardados mas não aparecem na entrada.
await cad('client', {name: 'Cliente Antigo Exemplo (fictício, inativo)', owner: 'client'});
let s = await estado();
const cli = n => s.clients.find(c => c.name.startsWith(n)).id;
await op('catalog_toggle', {entity: 'client', id: cli('Cliente Antigo'), active: false});
s = await estado();
const liga = (mat, nome) => s.alloys.find(a => a.material_id === mat && a.name === nome).id;
const esp = v => s.thicknesses.find(t => t.value === v).id;

// 3. Entradas (recebimento) — NFs e relatórios fictícios, gavetas válidas (A-01..A-20, B-01..B-12, C-01..C-04).
const entradas = [
  {k: 'E1', cliente: 'Empresa', mat: 'MAT_CARBON', liga: 'SAE 1020', esp: 3, w: 3000, h: 1500, q: 6, g: 'A-01', nf: '10001', arrived: '2026-09-02', dest: 'store', car: 'Chapa laminada a frio'},
  {k: 'E2', cliente: 'Empresa', mat: 'MAT_CARBON', liga: 'ASTM A36', esp: 6.35, w: 2500, h: 1250, q: 4, g: 'A-02', nf: '10002', arrived: '2026-09-05', dest: 'store', car: 'Chapa grossa'},
  {k: 'E3', cliente: 'Metalúrgica Horizonte', mat: 'MAT_INOX', liga: 'AISI 304', esp: 2, w: 3000, h: 1250, q: 5, g: 'B-03', nf: '20031', arrived: '2026-09-10', dest: 'store', car: 'Acabamento 2B'},
  {k: 'E4', cliente: 'Indústria Vale Azul', mat: 'MAT_ALUMINUM', liga: 'AA 5052', esp: 3, w: 2000, h: 1000, q: 8, g: 'C-01', nf: '30107', arrived: '2026-09-18', dest: 'store', car: 'Liga naval'},
  {k: 'E5', cliente: 'Caldeiraria Ponte Nova', mat: 'MAT_CARBON', liga: 'ASTM A36', esp: 9.5, w: 2000, h: 1000, q: 3, g: 'A-05', nf: '40012', arrived: '2026-09-25', dest: 'store', car: ''},
  {k: 'E6', cliente: 'Máquinas Serra Clara', mat: 'MAT_CARBON', liga: 'SAE 1020', esp: 4.75, w: 2500, h: 1250, q: 2, g: 'B-07', nf: '50220', arrived: '2026-10-01', dest: 'return', car: 'Material do cliente para devolução'},
  {k: 'E7', cliente: 'Metalúrgica Horizonte', mat: 'MAT_INOX', liga: 'AISI 304', esp: 2, w: 1500, h: 1000, q: 1, g: 'B-04', nf: '20044', arrived: '2026-10-03', dest: 'return', car: 'Retorno sem uso'},
  {k: 'E8', cliente: 'Empresa', mat: 'MAT_CARBON', liga: 'SAE 1020', esp: 3, w: 0, h: 0, q: 1, g: 'A-10', nf: '10019', arrived: '2026-10-08', dest: 'store', car: 'Retalho com recorte', pontos: EXAMPLE},
];
const item = {};
for (const e of entradas) {
  const c = s.clients.find(x => x.name.startsWith(e.cliente) && x.active);
  const r = await op('entry', {clientId: c.id, materialId: e.mat, alloyId: liga(e.mat, e.liga), thicknessId: esp(e.esp), nf: 'DEMO-' + e.nf, nfItem: '1',
    report: 'RE-DEMO-' + e.nf.slice(-3), arrived: e.arrived, location: gaveta(e.g), destination: e.dest, quantity: e.q, width: e.w, height: e.h,
    points: e.pontos ?? [], characteristic: e.car});
  item[e.k] = r.itemId;
}

// 4. Planos de corte, OPs, cancelamento, cortes, reentradas — tudo pelas regras do sistema.
const reserva = async (k, q, plano, ops, extra = {}) => { await op('reserve', {itemId: item[k], quantity: q, plan: plano, productionOrders: ops, destination: 'store', ...extra}); s = await estado(); return s.reservations.find(r => r.plan === plano).id; };
const R1 = await reserva('E1', 2, 'PC-DEMO-001', 'OP-DEMO-5001', {expected: true});
await op('edit_reservation', {reservationId: R1, productionOrders: 'OP-DEMO-5001, OP-DEMO-5002'});
await op('cut', {reservationId: R1, confirmedBy: 'Conferente de demonstração'});
await op('receive_return', {returnId: R1, quantity: 1, width: 1200, height: 800, location: gaveta('A-11'), destination: 'store'});
const R2 = await reserva('E2', 1, 'PC-DEMO-002', 'OP-DEMO-5010');
await op('cancel_reservation', {reservationId: R2});                               // cancelado: só no histórico
const R3 = await reserva('E2', 2, 'PC-DEMO-003', 'OP-DEMO-5011', {expected: true});
await op('cut', {reservationId: R3, confirmedBy: 'Conferente de demonstração'});    // reentrada PENDENTE (para mostrar ao vivo)
const R4 = await reserva('E3', 2, 'PC-DEMO-004', 'OP-DEMO-6001, OP-DEMO-6002');    // reserva ATIVA (para cortar ao vivo)
const R5 = await reserva('E4', 3, 'PC-DEMO-005', 'OP-DEMO-7001');
await op('cut', {reservationId: R5, confirmedBy: 'Conferente de demonstração'});    // sem sobra prevista
await op('no_return', {returnId: R5, note: 'Aproveitamento total da chapa (exemplo)'});
const R6 = await reserva('E5', 1, 'PC-DEMO-006', 'OP-DEMO-8001', {expected: true});
await op('cut', {reservationId: R6, confirmedBy: 'Conferente de demonstração'});
await op('receive_return', {returnId: R6, quantity: 1, width: 900, height: 600, location: gaveta('A-06'), destination: 'store'});
await reserva('E4', 2, 'PC-DEMO-007', 'OP-DEMO-7002');                              // outra reserva ativa
await op('ship', {itemId: item.E7, delivery: 'Retirada pelo cliente — romaneio DEMO-77'});  // devolução física concluída
// E6 (destino devolução) fica disponível para demonstrar a devolução ao vivo.

// 5. Conferências finais.
s = await estado();
const v = invariantes(s);
if (v.length) throw Error('Invariantes violadas: ' + v.join('; '));
const peso = {};
for (const i of s.items.filter(i => i.status === 'stored' && i.quantity > 0)) {
  const p = parseDrawer(i.location); if ('error' in p) throw Error(`Gaveta inválida em ${i.id}: ${i.location}`);
  peso[drawerKey(i.location)] = (peso[drawerKey(i.location)] || 0) + unitWeight(i) * i.quantity;
}
for (const [g, kg] of Object.entries(peso)) if (kg > DRAWER_LIMIT_KG) throw Error(`Gaveta ${g} acima do limite: ${kg.toFixed(1)} kg`);
const integridade = conn.prepare('PRAGMA integrity_check').get();
if (Object.values(integridade)[0] !== 'ok') throw Error('integrity_check: ' + JSON.stringify(integridade));
if (conn.prepare('PRAGMA foreign_key_check').all().length) throw Error('foreign_key_check falhou');
conn.exec('PRAGMA journal_mode=DELETE'); conn.exec('VACUUM'); conn.close();
const cont = Object.fromEntries(['clients', 'lots', 'items', 'reservations', 'returns', 'events'].map(k => [k, s[k].length]));
console.log(JSON.stringify({arquivo: saida, contagens: cont, gavetasKg: Object.fromEntries(Object.entries(peso).map(([g, kg]) => [g, Math.round(kg * 10) / 10])),
  reservas: Object.fromEntries(['reserved', 'cut', 'cancelled'].map(st => [st, s.reservations.filter(r => r.status === st).length])),
  reentradas: Object.fromEntries(['pending', 'received', 'none', 'not_expected'].map(st => [st, s.returns.filter(r => r.status === st).length]))}, null, 1));
