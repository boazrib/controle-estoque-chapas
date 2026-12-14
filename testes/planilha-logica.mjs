// Etapa 3 — lógica da planilha do estoque (app/stock-sheet.ts) e contrato com o servidor: o que a planilha monta para
// uma célula ou uma colagem é enviado ao servidor real (PGlite descartável) e precisa ser aceito; o que ela bloqueia, o
// servidor também recusa. Bancos: SOMENTE PGlite em memória com a cópia da linha de base.
// Uso: node --import ./testes/resolver-ts.mjs testes/planilha-logica.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readInventory } from '../app/api/inventory/service.ts';
import { readCellHistory } from '../app/api/inventory/history.ts';
import { EXAMPLE } from '../app/core.ts';
import { SHEET_COLUMNS, cellLock, drawerWarnings, parseDate, parseNumber, parseTsv, planChanges, sheetContext, toTsv } from '../app/stock-sheet.ts';
import { aplicarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { LINHA_BASE, SAIDA, copiaDescartavel, falha, igual, novoPglite, ok, resultadosDosTestes, teste } from './apoio.mjs';
import { entrada, op, reservar } from './executar-testes.mjs';

mkdirSync(SAIDA, { recursive: true });
const col = (key) => SHEET_COLUMNS.findIndex(c => c.key === key);

await teste('Planilha: ordem das 14 colunas da fábrica e cabeçalho "Gaveta"', async () => {
  igual(SHEET_COLUMNS.slice(0, 14).map(c => c.key), ['arrived', 'client', 'thickness', 'width', 'height', 'quantity', 'kg', 'material', 'alloy',
    'characteristic', 'nf', 'report', 'location', 'usage_date'], 'ordem: Data, Cliente, Espessura, Comprimento, Largura, Qtd, Peso, Material, Liga, Característica, Nota, Nº relatório, Gaveta, Data de utilização');
  igual(SHEET_COLUMNS[col('location')].title, 'Gaveta', 'cabeçalho Gaveta');
  igual(SHEET_COLUMNS.filter(c => !c.field).map(c => c.key), ['kg', 'usage_date', 'kind', 'state', 'plan', 'op', 'id'], 'somente consulta: Peso, Data de utilização, Tipo, Status, Plano, OP, Código');
});

await teste('Planilha: números e datas como no Excel em português', async () => {
  const n = [['1.234,5', 1234.5], ['1234,5', 1234.5], ['1234.5', 1234.5], ['6,35', 6.35], ['1.000', 1000], ['2500', 2500], [' 3 mm', 3],
    ['', null], ['abc', null], ['1,2,3', null], ['12.34.5', null]];
  for (const [t, v] of n) igual(parseNumber(t), v, 'número ' + JSON.stringify(t));
  const d = [['28/10/2026', '2026-10-28'], ['1/2/2026', '2026-02-01'], ['28/10/26', '2026-10-28'], ['2026-10-28', '2026-10-28'],
    ['30/02/2026', null], ['2026-02-30', null], ['10-28-2026', null], ['', null]];
  for (const [t, v] of d) igual(parseDate(t), v, 'data ' + JSON.stringify(t));
});

await teste('Planilha: copiar e colar no formato do Excel (tabulação, aspas, quebras de linha)', async () => {
  igual(parseTsv('a\tb\r\nc\td\r\n'), [['a', 'b'], ['c', 'd']], 'linha final vazia do Excel ignorada');
  igual(parseTsv('"x\ty"\t"linha 1\nlinha 2"\t"aspas ""dentro"""'), [['x\ty', 'linha 1\nlinha 2', 'aspas "dentro"']], 'aspas do Excel');
  igual(parseTsv('A-01'), [['A-01']], 'célula única');
  const m = [['Decapada', 'NF "12"'], ['', 'tab\taqui']];
  igual(parseTsv(toTsv(m)), m, 'ida e volta');
});

// ---------- dados reais do servidor (PGlite descartável)
const pg = await novoPglite();
try {
  await aplicarMigracoes(pg.q, () => {});
  const r0 = await migrar(pg.q, copiaDescartavel(LINHA_BASE, 'base-etapa3.sqlite').caminho, { log: () => {} });
  ok(r0.resultado.startsWith('APROVADA'), 'linha de base', r0.resultado);
  const s0 = await readInventory(pg.app);
  const cat = { materialId: 'MAT_CARBON', alloyId: s0.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id,
    thicknessId: s0.thicknesses.find(t => t.active).id, clientId: 'CLIENT_EMPRESA' };
  // Cadastros próprios do teste (a linha de base tem uma só espessura ativa e um só material com liga).
  await op(pg.app, 'catalog_save', { entity: 'thickness', value: 9.876 });
  await op(pg.app, 'catalog_save', { entity: 'material', name: 'Material E3', density: 2.7 });
  const matE3 = (await readInventory(pg.app)).materials.find(m => m.name === 'Material E3');
  await op(pg.app, 'catalog_save', { entity: 'alloy', name: 'Liga E3', materialId: matE3.id });
  const livre = await entrada(pg.app, cat, 3), livre2 = await entrada(pg.app, cat, 2);
  const reservada = await entrada(pg.app, cat, 4); await reservar(pg.app, reservada, 1, 'E3-ATIVO');
  const mae = await entrada(pg.app, cat, 3), R = await reservar(pg.app, mae, 1, 'E3-CORTE', { expected: true });
  await op(pg.app, 'cut', { reservationId: R.id, confirmedBy: 'X' });
  const ret = (await readInventory(pg.app)).returns.find(x => x.reservation_id === R.id);
  await op(pg.app, 'receive_return', { returnId: ret.id, width: 500, height: 400, quantity: 1, location: 'B-02', destination: 'store', points: [] });
  const contorno = await entrada(pg.app, cat, 2, { points: EXAMPLE, width: 0, height: 0 });
  let s, rows, ctxFor, catalogs, retalho;
  const carregar = async () => {
    s = await readInventory(pg.app);
    const lots = Object.fromEntries(s.lots.map(l => [l.id, l]));
    rows = s.items.filter(i => i.status === 'stored' && i.quantity > 0).sort((a, b) => a.id.localeCompare(b.id)).map(item => ({ item, lot: lots[item.lot_id] }));
    ctxFor = sheetContext(s.items, s.reservations, s.returns);
    catalogs = { clients: s.clients, materials: s.materials, alloys: s.alloys, thicknesses: s.thicknesses };
    retalho = s.items.find(i => i.parent_id === mae);
  };
  await carregar();
  const at = (id) => rows.findIndex(r => r.item.id === id);
  const plano = (id, key, matrix, single = false) => planChanges({ matrix, rowIndex: at(id), colIndex: col(key), rows, columns: SHEET_COLUMNS, items: s.items, catalogs, ctxFor, single });
  const enviar = (p) => op(pg.app, 'edit_item', { changes: p.changes, ...(p.confirmAffected.length ? { confirmAffected: p.confirmAffected } : {}) });

  await teste('Planilha: cadeados por célula iguais às regras do servidor', async () => {
    const lock = (id, key) => cellLock(s.items.find(i => i.id === id), SHEET_COLUMNS[col(key)], ctxFor(s.items.find(i => i.id === id)));
    igual(lock(livre, 'location'), null, 'gaveta livre');
    ok(/ajuste de inventário/.test(lock(livre, 'quantity')), 'Qtd: ajuste');
    ok(/confirmação do corte/.test(lock(livre, 'usage_date')), 'Data de utilização');
    ok(/imutável/.test(lock(livre, 'id')), 'Código imutável');
    ok(/calculado/i.test(lock(livre, 'kg')), 'Peso calculado');
    ok(/plano de corte ativo/.test(lock(reservada, 'thickness')), 'plano ativo');
    ok(/corte confirmado/.test(lock(mae, 'width')), 'corte confirmado');
    ok(/Retalho/.test(lock(retalho.id, 'material')), 'retalho');
    ok(/contorno/.test(lock(contorno, 'height')), 'contorno');
    igual(lock(reservada, 'characteristic'), null, 'característica com plano: editável');
  });

  await teste('Planilha + servidor: uma célula (gaveta) — plano aceito pelo servidor e registrado', async () => {
    const p = plano(livre, 'location', [['a5']], true);
    igual([p.cells[0].status, p.changes.length, p.changes[0].value, p.changes[0].expected], ['valida', 1, 'A-05', 'A-07'], 'plano');
    await enviar(p); await carregar();
    igual(s.items.find(i => i.id === livre).location, 'A-05', 'gravado');
    igual((await readCellHistory(pg.app, livre, 'location')).changes.length, 1, 'histórico da célula');
    igual(plano(livre, 'location', [['A-05']], true).cells[0].status, 'sem-mudanca', 'mesmo valor: sem mudança (nada é enviado)');
    igual(plano(livre, 'location', [['Z-1']], true).cells[0].status, 'invalida', 'gaveta inválida');
    igual(plano(livre, 'characteristic', [['']], true).cells[0].status, 'sem-mudanca', 'apagar o que já está vazio');
  });

  await teste('Planilha + servidor: colagem com tudo válido — uma gravação, valores e cadastros pelo nome', async () => {
    const espessura = s.thicknesses.find(t => t.active && Number(t.value) !== Number(s.items.find(i => i.id === livre2).thickness));
    // Colagem a partir da Espessura de livre2: Espessura, Comprimento, Largura (3 colunas) + Característica noutra colagem.
    const p = plano(livre2, 'thickness', [[String(espessura.value).replace('.', ','), '2.500', '1.250']]);
    igual(p.counts, { valida: 3, 'sem-mudanca': 0, ignorada: 0, bloqueada: 0, invalida: 0 }, 'três válidas');
    ok(p.canSave, 'pode salvar');
    await enviar(p); await carregar();
    const it = s.items.find(i => i.id === livre2);
    igual([Number(it.thickness), Number(it.width), Number(it.height), Number(it.area)], [Number(espessura.value), 2500, 1250, 2500 * 1250], 'gravado com área recalculada');
  });

  await teste('Planilha: colagem com bloqueios, inválidas e ignoradas — não salva nada', async () => {
    const antes = JSON.stringify(s.items);
    // Começando na Qtd de "reservada": Qtd (ignorada), Peso (ignorada), Material (bloqueado: plano ativo).
    const p = plano(reservada, 'quantity', [['9', '123', 'Aço inox']]);
    igual(p.cells.map(c => c.status), ['ignorada', 'ignorada', 'bloqueada'], 'Qtd e Peso ignorados; material bloqueado');
    ok(!p.canSave && /plano de corte ativo/.test(p.cells[2].message), 'não pode salvar', p.cells[2]);
    // Linhas fixas (a ordem por código é aleatória entre execuções).
    const tres = [livre, livre2, reservada].map(id => rows[at(id)]);
    const p2 = planChanges({ matrix: [['B-01'], ['ZZ'], ['']], rowIndex: 0, colIndex: col('location'), rows: tres, columns: SHEET_COLUMNS, items: s.items, catalogs, ctxFor });
    const st = p2.cells.map(c => c.status);
    ok(st[0] === 'valida' && st[1] === 'invalida' && st[2] === 'ignorada', 'válida, inválida e vazia (ignorada, nada é apagado)', st);
    ok(!p2.canSave, 'uma inválida impede tudo');
    const p3 = plano(rows[rows.length - 1].item.id, 'characteristic', [['x'], ['y']]);
    igual(p3.cells[1].status, 'ignorada', 'além da última linha: ignorada');
    const p4 = plano(livre, 'usage_date', [['01/01/2026', 'X', 'Y', 'Z', 'W', 'V', 'U']]);
    igual(p4.cells.filter(c => c.status === 'ignorada').length, 7, 'Data de utilização, Tipo, Status, Plano, OP, Código e além da última coluna: ignoradas');
    igual(JSON.stringify((await readInventory(pg.app)).items), antes, 'nada gravado');
  });

  await teste('Planilha + servidor: campo do lote — lista do lote (chapa original + retalho) aceita pelo servidor', async () => {
    const lotMae = rows[at(mae)].lot;
    const p = planChanges({ matrix: [['NF-E3']], rowIndex: rows.findIndex(r => r.item.id === retalho.id), colIndex: col('nf'), rows, columns: SHEET_COLUMNS, items: s.items, catalogs, ctxFor, single: true });
    igual([p.cells[0].status, [...p.confirmAffected].sort()], ['valida', [mae, retalho.id].sort()], 'confirmação exige a chapa original e o retalho');
    igual(p.lots[0].members.map(m => m.role).sort(), ['chapa original', 'retalho'], 'papéis listados');
    await falha(op(pg.app, 'edit_item', { changes: p.changes }), /Confirme a lista/, 'sem a lista: servidor recusa');
    await enviar(p); await carregar();
    igual(s.lots.find(l => l.id === lotMae.id).nf, 'NF-E3', 'nota do lote corrigida');
    const dois = [rows[at(mae)], rows[at(retalho.id)]];
    const pd = planChanges({ matrix: [['N1'], ['N2']], rowIndex: 0, colIndex: col('nf'), rows: dois, columns: SHEET_COLUMNS, items: s.items, catalogs, ctxFor });
    ok(pd.cells.every(c => c.status === 'invalida') && /valores diferentes/.test(pd.cells[0].message), 'mesmo lote, valores diferentes: inválidas', pd.cells);
    const pi = planChanges({ matrix: [['N3'], ['N3']], rowIndex: 0, colIndex: col('nf'), rows: dois, columns: SHEET_COLUMNS, items: s.items, catalogs, ctxFor });
    igual([pi.cells.map(c => c.status), pi.changes.length], [['valida', 'sem-mudanca'], 1], 'mesmo valor: aplicado uma vez');
  });

  await teste('Planilha + servidor: material e liga — compatibilidade antecipada e aceita', async () => {
    const outro = s.materials.find(m => m.name === 'Material E3'), liga = s.alloys.find(a => a.name === 'Liga E3');
    const so = plano(livre, 'material', [[outro.name]], true);
    ok(so.cells[0].status === 'invalida' && /liga atual/.test(so.cells[0].message), 'material sem a liga compatível', so.cells[0]);
    const junto = plano(livre, 'material', [[outro.name, liga.name]]);
    igual(junto.cells.map(c => c.status), ['valida', 'valida'], 'material + liga na mesma linha');
    await enviar(junto); await carregar();
    const it = s.items.find(i => i.id === livre);
    igual([it.material, it.alloy, Number(it.density)], [outro.name, liga.name, Number(outro.density)], 'gravado com a densidade do cadastro');
  });

  await teste('Planilha: aviso de 2.000 kg ao mudar de gaveta (aviso, não bloqueio)', async () => {
    // Quantidade que passa de 2.000 kg numa gaveta vazia (chapa de 1000 × 2000 mm na espessura e densidade do cadastro).
    const unidade = 1000 * 2000 * Number(s.thicknesses.find(t => t.id === cat.thicknessId).value) * Number(s.materials.find(m => m.id === 'MAT_CARBON').density) / 1e6;
    const pesada = await entrada(pg.app, cat, Math.ceil(2050 / unidade)); await carregar();
    const w = drawerWarnings(s.items, [{ itemId: pesada, to: 'C-04' }, { itemId: livre, to: 'C-04' }]);
    ok(w.length === 1 && /C-04 ficará com .* kg, acima do limite/.test(w[0]) && /aviso/.test(w[0]), 'aviso da gaveta', w);
    const p = plano(pesada, 'location', [['C-03']], true);
    ok(p.canSave, 'a gravação continua permitida');
    igual(drawerWarnings(s.items, [{ itemId: livre, to: 'C-02' }]), [], 'gaveta leve: sem aviso');
  });

  await teste('Planilha: limite de 500 células por gravação', async () => {
    const muitos = rows.slice(0, 1);
    const p = planChanges({ matrix: [['x']], rowIndex: 0, colIndex: col('characteristic'), rows: muitos, columns: SHEET_COLUMNS, items: s.items, catalogs, ctxFor, maxChanges: 0 });
    ok(!p.canSave && /No máximo 0 células/.test(p.warnings[0]), 'acima do limite não salva', p.warnings);
  });
} finally { await pg.fechar(); }

const res = resultadosDosTestes(), falhas = res.filter(r => r.falha), total = res.reduce((a, r) => a + r.verificacoes, 0);
writeFileSync(path.join(SAIDA, 'relatorio-planilha-logica.json'), JSON.stringify({ quando: new Date().toISOString(), testes: res }, null, 2));
console.log(`\nPlanilha (Etapa 3) — lógica e contrato com o servidor: ${res.length - falhas.length}/${res.length} testes aprovados, ${total} verificações.`);
process.exitCode = falhas.length ? 1 : 0;
