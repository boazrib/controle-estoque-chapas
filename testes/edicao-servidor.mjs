// Etapa 2 — servidor da planilha do estoque: edit_item (células e colagem), adjust_quantity, admin_correction,
// label_replaced, data de utilização gravada no corte, consultas (histórico, impacto, etiquetas), permissões e auditoria.
// Bancos: SOMENTE novos e descartáveis — PGlite em memória e cópia SQLite da linha de base (testes\saida\<execução>\).
// A suíte é exportada para testes/edicao-pg-real.mjs (PostgreSQL real, schema próprio apagado no fim).
// Uso: node --import ./testes/resolver-ts.mjs testes/edicao-servidor.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clock, readInventory, AUDIT_UNAVAILABLE } from '../app/api/inventory/service.ts';
import { readCellHistory, readItemHistory, readLabelStatus } from '../app/api/inventory/history.ts';
import { editImpact, editMutation } from '../app/api/inventory/edit-service.ts';
import { runQuery } from '../app/api/inventory/queries.ts';
import { usageDateFor, dateInSaoPaulo } from '../app/edit-rules.ts';
import { EXAMPLE } from '../app/core.ts';
import { podeExecutar } from '../lib/auth/usuario.ts';
import { aplicarMigracoes, listarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { auditar } from '../scripts/pg/auditoria-integridade.mjs';
import { LINHA_BASE, SAIDA, USUARIO, aplicarAuditoriaSqlite, copiaDescartavel, falha, igual, novoPglite, ok,
  resultadosDosTestes, sha256, sqliteDescartavel, teste } from './apoio.mjs';
import { entrada, op, reservar, semViolacoes } from './executar-testes.mjs';

const principal = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
let seq = 0;
const oid = (p) => `etapa2-${p}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
const estado = (app) => readInventory(app);
const item = async (app, id) => (await estado(app)).items.find(i => i.id === id);
const lote = async (app, id) => (await estado(app)).lots.find(l => l.id === id);
const mudancas = async (raw) => Number((await raw('SELECT count(*) AS n FROM item_changes'))[0].n);
const edit = (app, changes, extra = {}, operationId) => op(app, 'edit_item', { changes, ...extra }, operationId);
const MOTIVO = 'Conferência física do estoque em 28/10';

// Cadastros próprios do teste (determinísticos), criados pela própria operação de cadastro.
async function cadastros(app) {
  const s0 = await estado(app);
  const novo = async (entity, campos, achar) => {
    const ja = achar(await estado(app)); if (ja) return ja;
    await op(app, 'catalog_save', { entity, ...campos }); return achar(await estado(app));
  };
  const matA = await novo('material', { name: 'Material Etapa2 A', density: 2.5 }, s => s.materials.find(m => m.name === 'Material Etapa2 A'));
  const matB = await novo('material', { name: 'Material Etapa2 B', density: 8 }, s => s.materials.find(m => m.name === 'Material Etapa2 B'));
  const ligaA1 = await novo('alloy', { name: 'Liga E2-A1', materialId: matA.id }, s => s.alloys.find(a => a.name === 'Liga E2-A1'));
  const ligaA2 = await novo('alloy', { name: 'Liga E2-A2', materialId: matA.id }, s => s.alloys.find(a => a.name === 'Liga E2-A2'));
  const ligaB1 = await novo('alloy', { name: 'Liga E2-B1', materialId: matB.id }, s => s.alloys.find(a => a.name === 'Liga E2-B1'));
  const esp1 = await novo('thickness', { value: 7.123 }, s => s.thicknesses.find(t => Number(t.value) === 7.123));
  const esp2 = await novo('thickness', { value: 8.456 }, s => s.thicknesses.find(t => Number(t.value) === 8.456));
  const cliC = await novo('client', { name: 'Cliente Etapa2', owner: 'client' }, s => s.clients.find(c => c.name === 'Cliente Etapa2'));
  const cliD = await novo('client', { name: 'Dono Etapa2', owner: 'company' }, s => s.clients.find(c => c.name === 'Dono Etapa2'));
  ok(s0 && matA && matB && ligaA1 && ligaA2 && ligaB1 && esp1 && esp2 && cliC && cliD, 'cadastros do teste');
  return { matA, matB, ligaA1, ligaA2, ligaB1, esp1, esp2, cliC, cliD, cat: { materialId: matA.id, alloyId: ligaA1.id, thicknessId: esp1.id, clientId: cliD.id } };
}
// Chapa com um corte confirmado e o retalho recebido (mesmo lote); opcionalmente com contorno.
async function chapaComRetalho(app, k, qtd = 3, retalho = {}) {
  const mae = await entrada(app, k.cat, qtd);
  const R = await reservar(app, mae, 1, oid('PLANO'), { expected: true });
  await op(app, 'cut', { reservationId: R.id, confirmedBy: 'Conferente Etapa 2' });
  const ret = (await estado(app)).returns.find(r => r.reservation_id === R.id);
  await op(app, 'receive_return', { returnId: ret.id, width: 500, height: 400, quantity: 1, location: 'B-02', destination: 'store', points: [], ...retalho });
  const filho = (await estado(app)).items.find(i => i.parent_id === mae && i.return_id === ret.id);
  return { mae, filho: filho.id, reserva: R };
}

export async function suiteEdicao(N, app, raw, { pg = false, q = null } = {}) {
  const k = await cadastros(app);
  const A = await entrada(app, k.cat, 3);            // chapa livre: 1000 × 2000, gaveta A-07

  await teste(`${N}: edição direta — Característica e Gaveta (auditoria, movimentação e usuário)`, async () => {
    const antes = await mudancas(raw), opId = oid('direta');
    await edit(app, [{ itemId: A, field: 'characteristic', expected: '', value: '  Decapada   a frio ' }, { itemId: A, field: 'location', expected: 'A-07', value: 'a8' }], {}, opId);
    const i = await item(app, A);
    igual([i.characteristic, i.location], ['Decapada a frio', 'A-08'], 'valores gravados (texto limpo, gaveta normalizada)');
    const linhas = await raw('SELECT field, scope, old_value, new_value, kind, affects_label, actor FROM item_changes WHERE operation_id=? ORDER BY field', [opId]);
    igual(linhas.map(l => [l.field, l.scope, l.old_value, l.new_value, l.kind, Number(l.affects_label), l.actor]),
      [['characteristic', 'item', '', 'Decapada a frio', 'edicao', 0, USUARIO.email], ['location', 'item', 'A-07', 'A-08', 'edicao', 1, USUARIO.email]], 'uma linha por campo');
    const ev = (await estado(app)).events.filter(e => e.operation_id === opId);
    igual(ev.length, 1, 'uma movimentação'); igual([ev[0].type, ev[0].item_id, ev[0].actor], ['edit_item', A, USUARIO.email], 'tipo, chapa e usuário');
    ok(ev[0].description.includes('Gaveta: A-07 → A-08'), 'descrição com antes e depois', ev[0].description);
    igual(await mudancas(raw), antes + 2, '2 registros de auditoria');
  });

  await teste(`${N}: recusas sem gravar nada (valor visto desatualizado, gaveta inválida, campos não editáveis)`, async () => {
    const antes = await mudancas(raw), i0 = await item(app, A);
    await falha(edit(app, [{ itemId: A, field: 'location', expected: 'A-07', value: 'A-09' }]), /alterado por outra pessoa/, 'valor visto desatualizado');
    await falha(edit(app, [{ itemId: A, field: 'location', value: 'A-09' }]), /valor anterior ausente/, 'sem valor visto');
    await falha(edit(app, [{ itemId: A, field: 'location', expected: 'A-08', value: 'Z-99' }]), /Gaveta:.*Z-99|Não existe gaveta/, 'gaveta com letra inexistente');
    await falha(edit(app, [{ itemId: A, field: 'location', expected: 'A-08', value: 'A-25' }]), /A-25 não existe/, 'gaveta fora da faixa');
    await falha(edit(app, [{ itemId: A, field: 'quantity', expected: 3, value: 9 }]), /ajuste de inventário/, 'quantidade');
    await falha(edit(app, [{ itemId: A, field: 'usage_date', expected: null, value: '2026-10-28' }]), /confirmação do corte/, 'data de utilização');
    for (const f of ['id', 'parent_id', 'return_id', 'lot_id', 'points', 'status', 'kg', 'reserved', 'kind', 'destination'])
      await falha(edit(app, [{ itemId: A, field: f, expected: i0[f] ?? null, value: 'X' }]), /Somente consulta/, 'não editável: ' + f);
    await falha(edit(app, [{ itemId: 'NAO-EXISTE', field: 'location', expected: 'A-01', value: 'A-02' }]), /Material não encontrado/, 'chapa inexistente');
    await falha(edit(app, [{ itemId: A, field: 'location', expected: 'A-08', value: 'A-08' }]), /Nenhuma alteração/, 'valor igual');
    await falha(edit(app, []), /Nenhuma alteração enviada/, 'lista vazia');
    await falha(edit(app, [{ itemId: A, field: 'characteristic', expected: 'Decapada a frio', value: 'x'.repeat(301) }]), /300 caracteres/, 'característica longa');
    igual(await item(app, A), i0, 'chapa intacta'); igual(await mudancas(raw), antes, 'nenhuma auditoria gravada');
  });

  await teste(`${N}: características físicas em chapa sem vínculo (cadastros, densidade e área recalculadas)`, async () => {
    const i0 = await item(app, A), opId = oid('fisica');
    await falha(edit(app, [{ itemId: A, field: 'material', expected: i0.material, value: k.matB.id }]), /liga atual .* não pertence ao novo material/, 'material sem liga compatível');
    await falha(edit(app, [{ itemId: A, field: 'alloy', expected: i0.alloy, value: k.ligaB1.id }]), /não pertence ao material/, 'liga de outro material');
    await falha(edit(app, [{ itemId: A, field: 'thickness', expected: i0.thickness, value: 'NAO-EXISTE' }]), /espessura ativa/, 'espessura fora do cadastro');
    await falha(edit(app, [{ itemId: A, field: 'width', expected: i0.width, value: '-5' }]), /número positivo/, 'medida negativa');
    await edit(app, [{ itemId: A, field: 'material', expected: i0.material, value: k.matB.id }, { itemId: A, field: 'alloy', expected: i0.alloy, value: k.ligaB1.id },
      { itemId: A, field: 'thickness', expected: i0.thickness, value: k.esp2.id }, { itemId: A, field: 'width', expected: i0.width, value: '2500' }], {}, opId);
    const i = await item(app, A);
    igual([i.material, i.alloy, Number(i.thickness), Number(i.density), Number(i.width), Number(i.area)], ['Material Etapa2 B', 'Liga E2-B1', 8.456, 8, 2500, 2500 * Number(i0.height)], 'valores, densidade e área');
    const campos = (await raw('SELECT field FROM item_changes WHERE operation_id=? ORDER BY field', [opId])).map(r => r.field);
    igual(campos, ['alloy', 'area', 'density', 'material', 'thickness', 'width'], 'derivados (área e densidade) também auditados');
  });

  const CR = await chapaComRetalho(app, k);          // mãe com corte confirmado + retalho no mesmo lote
  const contorno = await chapaComRetalho(app, k, 3, { points: EXAMPLE, width: 0, height: 0 });
  const Rv = await entrada(app, k.cat, 4); await reservar(app, Rv, 1, oid('ATIVO'));

  await teste(`${N}: travas de vínculo (plano ativo, corte, retalhos, retalho, contorno, consumido)`, async () => {
    const antes = await mudancas(raw);
    const tenta = async (id, field, value, re, msg) => { const i = await item(app, id); await falha(edit(app, [{ itemId: id, field, expected: i[field], value }]), re, msg); };
    await tenta(Rv, 'thickness', k.esp2.id, /plano de corte ativo/, 'plano ativo');
    await tenta(CR.mae, 'width', '1500', /corte confirmado/, 'corte confirmado');
    await tenta(CR.filho, 'thickness', k.esp2.id, /Retalho/, 'retalho');
    await tenta(contorno.filho, 'width', '600', /contorno desenhado/, 'contorno');
    const so = await entrada(app, k.cat, 2), R = await reservar(app, so, 1, oid('SO'));
    await op(app, 'cut', { reservationId: R.id, confirmedBy: 'X' });
    const r2 = (await estado(app)).returns.find(r => r.reservation_id === R.id);
    await op(app, 'no_return', { returnId: r2.id, note: 'sem sobra' });
    await tenta(so, 'thickness', k.esp2.id, /corte confirmado/, 'chapa com corte');
    const mae2 = await entrada(app, k.cat, 1), R3 = await reservar(app, mae2, 1, oid('TOTAL'), { expected: true });
    await op(app, 'cut', { reservationId: R3.id, confirmedBy: 'X' });
    await tenta(mae2, 'characteristic', 'qualquer', /consumido ou devolvido/, 'chapa consumida');
    igual(await mudancas(raw), antes, 'nada gravado');
    await edit(app, [{ itemId: Rv, field: 'characteristic', expected: '', value: 'Pode com plano' }, { itemId: Rv, field: 'location', expected: 'A-07', value: 'A-10' }]);
    igual([(await item(app, Rv)).characteristic, (await item(app, Rv)).location], ['Pode com plano', 'A-10'], 'característica e gaveta continuam editáveis com plano ativo');
    const imp = await editImpact(app, CR.mae, ['thickness', 'location', 'quantity', 'usage_date'], 'edicao');
    ok(/corte confirmado/.test(imp.locks.thickness) && imp.locks.location === null && /ajuste/.test(imp.locks.quantity) && /corte/.test(imp.locks.usage_date), 'impacto informa as travas', imp.locks);
  });

  await teste(`${N}: travas repetidas na gravação — outra pessoa muda o registro entre a leitura e a gravação`, async () => {
    const Z = await entrada(app, k.cat, 3), z0 = await item(app, Z), antes = await mudancas(raw), agora = () => new Date().toISOString();
    const recusa = async (statements, msg) => { const e = await app.batch(statements).then(() => null, x => x); ok(e && /CONSTRAINT|alterad/i.test(String(e?.message)), msg, e?.message ?? 'GRAVOU'); };
    // 1) leitura sem vínculo; antes de gravar, alguém reserva a chapa: a espessura não pode mudar.
    const m1 = await editMutation(app, 'edit_item', { changes: [{ itemId: Z, field: 'thickness', expected: z0.thickness, value: k.esp2.id }] }, agora(), 'x', oid('corrida1'));
    await reservar(app, Z, 1, oid('CORRIDA'));
    await recusa(m1.statements, 'espessura recusada pelo banco (plano criado depois da leitura)');
    igual(Number((await item(app, Z)).thickness), Number(z0.thickness), 'espessura intacta');
    // 2) dois usuários na mesma célula: o segundo a gravar vê o valor antigo e é recusado.
    const m2 = await editMutation(app, 'edit_item', { changes: [{ itemId: Z, field: 'location', expected: 'A-07', value: 'A-11' }] }, agora(), 'x', oid('corrida2'));
    await edit(app, [{ itemId: Z, field: 'location', expected: 'A-07', value: 'A-12' }]);
    await recusa(m2.statements, 'segunda gravação na mesma célula recusada');
    igual((await item(app, Z)).location, 'A-12', 'vale a primeira gravação');
    // 3) ajuste lido com 1 reservada; antes de gravar, mais 1 é reservada: não pode ficar abaixo do reservado.
    const m3 = await editMutation(app, 'adjust_quantity', { itemId: Z, expected: 3, quantity: 1, reason: MOTIVO }, agora(), 'x', oid('corrida3'));
    await reservar(app, Z, 1, oid('CORRIDA2'));
    await recusa(m3.statements, 'ajuste abaixo do novo reservado recusado');
    igual([(await item(app, Z)).quantity, (await item(app, Z)).reserved], [3, 2], 'quantidade e reservas intactas');
    igual(await mudancas(raw), antes + 1, 'só a gravação válida (gaveta) ficou auditada');
  });

  await teste(`${N}: campos do lote — confirmação explícita com a chapa original e os retalhos`, async () => {
    const L = (await item(app, CR.mae)).lot_id, l0 = await lote(app, L), opId = oid('lote');
    const imp = await editImpact(app, CR.filho, ['nf'], 'edicao');
    igual(imp.affected.map(a => a.id).sort(), [CR.mae, CR.filho].sort(), 'impacto lista a chapa original e o retalho');
    ok(imp.requiresConfirmation && imp.affected.find(a => a.id === CR.mae).role === 'chapa original', 'papéis na prévia');
    const ch = [{ itemId: CR.filho, field: 'nf', expected: l0.nf, value: 'NF-CORRIGIDA-' + seq }];
    await falha(edit(app, ch), /Confirme a lista/, 'sem confirmação');
    await falha(edit(app, ch, { confirmAffected: [CR.filho] }), /mudou desde a confirmação/, 'lista incompleta');
    await edit(app, ch, { confirmAffected: [CR.filho, CR.mae] }, opId);
    igual((await lote(app, L)).nf, ch[0].value, 'nota do lote corrigida');
    const linhas = await raw('SELECT item_id, scope, old_value, new_value FROM item_changes WHERE operation_id=? ORDER BY item_id', [opId]);
    igual(linhas.map(r => [r.item_id, r.scope, r.old_value, r.new_value]), [CR.mae, CR.filho].sort().map(id => [id, 'lote', l0.nf, ch[0].value]), 'auditoria individual em cada item');
    const h = await readCellHistory(app, CR.mae, 'nf');
    igual([h.changes.length, [...h.changes[0].affectedItems].sort()], [1, [CR.mae, CR.filho].sort()], 'histórico da célula: uma entrada, itens afetados');
    const i = await item(app, CR.filho);
    igual([i.lot_id, i.parent_id, i.return_id], [L, CR.mae, (await item(app, CR.filho)).return_id], 'vínculos preservados');
    await falha(edit(app, [{ itemId: CR.mae, field: 'arrived', expected: l0.arrived, value: '2999-01-01' }], { confirmAffected: [CR.mae, CR.filho] }), /futura/, 'data futura');
    await falha(edit(app, [{ itemId: CR.mae, field: 'arrived', expected: l0.arrived, value: '2026-02-30' }], { confirmAffected: [CR.mae, CR.filho] }), /inválida/, 'data inexistente');
    await falha(edit(app, [{ itemId: CR.mae, field: 'nf', expected: ch[0].value, value: '1' }, { itemId: CR.filho, field: 'nf', expected: ch[0].value, value: '2' }], { confirmAffected: [CR.mae, CR.filho] }), /valores diferentes/, 'colagem com valores diferentes no mesmo lote');
    await edit(app, [{ itemId: CR.mae, field: 'report', expected: l0.report, value: 'REL-77' }, { itemId: CR.filho, field: 'report', expected: l0.report, value: 'REL-77' }], { confirmAffected: [CR.mae, CR.filho] });
    igual((await lote(app, L)).report, 'REL-77', 'mesmo valor em chapas do mesmo lote: aplicado uma vez');
    await edit(app, [{ itemId: CR.mae, field: 'client', expected: l0.client, value: k.cliC.id }], { confirmAffected: [CR.mae, CR.filho] });
    igual([(await lote(app, L)).client, (await lote(app, L)).owner], ['Cliente Etapa2', 'client'], 'cliente e proprietário do cadastro');
  });

  await teste(`${N}: lote com devolução — cliente e nota protegidos`, async () => {
    const D = await chapaComRetalho(app, k, 3, { destination: 'return' });
    await op(app, 'ship', { itemId: D.filho, delivery: 'Entrega E2' });
    const l = await lote(app, (await item(app, D.mae)).lot_id), antes = await mudancas(raw);
    await falha(edit(app, [{ itemId: D.mae, field: 'client', expected: l.client, value: k.cliC.id }], { confirmAffected: [D.mae, D.filho] }), /cliente não pode/, 'cliente');
    await falha(edit(app, [{ itemId: D.mae, field: 'nf', expected: l.nf, value: 'OUTRA' }], { confirmAffected: [D.mae, D.filho] }), /nota não pode/, 'nota');
    await falha(edit(app, [{ itemId: D.filho, field: 'location', expected: 'B-02', value: 'B-03' }]), /consumido ou devolvido/, 'item devolvido');
    igual(await mudancas(raw), antes, 'nada gravado');
  });

  await teste(`${N}: colagem — várias chapas, tudo ou nada, uma operação, idempotente`, async () => {
    const X = await entrada(app, k.cat, 2), Y = await entrada(app, k.cat, 2), antes = await mudancas(raw), opId = oid('colagem');
    await falha(edit(app, [{ itemId: X, field: 'location', expected: 'A-07', value: 'C-01' }, { itemId: Y, field: 'characteristic', expected: '', value: 'ok' },
      { itemId: Y, field: 'location', expected: 'A-07', value: 'Q-1' }]), /Gaveta/, 'uma célula inválida');
    igual([(await item(app, X)).location, (await item(app, Y)).characteristic, await mudancas(raw)], ['A-07', '', antes], 'nada gravado (tudo ou nada)');
    await falha(edit(app, [{ itemId: X, field: 'location', expected: 'A-07', value: 'C-01' }, { itemId: X, field: 'location', expected: 'A-07', value: 'C-02' }]), /duas vezes/, 'célula repetida');
    const ch = [{ itemId: X, field: 'location', expected: 'A-07', value: 'C-01' }, { itemId: X, field: 'characteristic', expected: '', value: '' },
      { itemId: Y, field: 'characteristic', expected: '', value: 'Lote colado' }, { itemId: Y, field: 'location', expected: 'A-07', value: 'C-02' }];
    const r1 = await edit(app, ch, {}, opId), r2 = await edit(app, ch, {}, opId);
    ok(r1.ok && !r1.repeated && r2.repeated, 'segunda chamada com o mesmo operationId não regrava');
    igual([(await item(app, X)).location, (await item(app, Y)).characteristic, (await item(app, Y)).location], ['C-01', 'Lote colado', 'C-02'], 'valores colados');
    igual([await mudancas(raw) - antes, (await estado(app)).events.filter(e => e.operation_id === opId).length], [3, 1], '3 auditorias (célula sem mudança ignorada), 1 movimentação');
  });

  await teste(`${N}: ajuste de inventário — justificativa, limites, reservas preservadas`, async () => {
    const i0 = await item(app, Rv), res0 = (await estado(app)).reservations.filter(r => r.item_id === Rv), antes = await mudancas(raw);
    const aj = (extra) => op(app, 'adjust_quantity', { itemId: Rv, expected: i0.quantity, reason: MOTIVO, ...extra });
    await falha(aj({ quantity: 5, reason: 'curta' }), /mínimo de 15/, 'justificativa curta');
    await falha(aj({ quantity: 0 }), /inteiro a partir de 1/, 'zero');
    await falha(aj({ quantity: 2.5 }), /inteiro/, 'fracionado');
    await falha(aj({ quantity: Number(i0.reserved) - 1 < 1 ? 0 : Number(i0.reserved) - 1 }), /inteiro a partir de 1|abaixo do reservado/, 'abaixo do reservado');
    await falha(aj({ quantity: i0.quantity }), /já é essa/, 'mesmo valor');
    await falha(aj({ quantity: 6, expected: 99 }), /alterado por outra pessoa/, 'valor visto desatualizado');
    igual(await mudancas(raw), antes, 'nada gravado nas recusas');
    const opId = oid('ajuste');
    await op(app, 'adjust_quantity', { itemId: Rv, expected: i0.quantity, quantity: 6, reason: MOTIVO }, opId);
    const i = await item(app, Rv);
    igual([i.quantity, i.reserved], [6, i0.reserved], 'quantidade ajustada, reservado igual');
    igual((await estado(app)).reservations.filter(r => r.item_id === Rv), res0, 'reservas intactas');
    const h = await readCellHistory(app, Rv, 'quantity');
    igual(h.changes.map(c => [c.kind, c.oldValue, c.newValue, c.reason, c.affectsLabel]), [['ajuste_quantidade', String(i0.quantity), '6', MOTIVO, false]], 'histórico do ajuste');
    const r = (await item(app, CR.filho));
    await falha(op(app, 'adjust_quantity', { itemId: CR.filho, expected: r.quantity, quantity: 11, reason: MOTIVO }), /área total do retalho/, 'retalho além da área cortada');
    await op(app, 'adjust_quantity', { itemId: CR.filho, expected: r.quantity, quantity: 2, reason: MOTIVO });
    igual((await item(app, CR.filho)).quantity, 2, 'retalho ajustado dentro da área');
  });

  await teste(`${N}: correção administrativa — chapa-mãe e retalhos na mesma transação`, async () => {
    const m0 = await item(app, CR.mae), f0 = await item(app, CR.filho), res0 = (await estado(app)).reservations.filter(r => r.item_id === CR.mae);
    const ch = [{ field: 'material', expected: m0.material, value: k.matB.id }, { field: 'alloy', expected: m0.alloy, value: k.ligaB1.id }, { field: 'thickness', expected: m0.thickness, value: k.esp2.id }];
    const imp = await editImpact(app, CR.mae, ['material', 'alloy', 'thickness'], 'correcao');
    igual([imp.requiresConfirmation, imp.affected.map(a => a.id).sort()], [true, [CR.mae, CR.filho].sort()], 'prévia: chapa e retalho');
    const antes = await mudancas(raw);
    await falha(op(app, 'admin_correction', { itemId: CR.mae, changes: ch, reason: MOTIVO }), /Confirme a lista/, 'sem confirmação');
    await falha(op(app, 'admin_correction', { itemId: CR.mae, changes: ch, reason: MOTIVO, confirmAffected: [CR.mae] }), /mudou desde a confirmação/, 'lista errada');
    await falha(op(app, 'admin_correction', { itemId: CR.mae, changes: ch, reason: 'curta', confirmAffected: [CR.mae, CR.filho] }), /mínimo de 15/, 'justificativa curta');
    await falha(op(app, 'admin_correction', { itemId: CR.filho, changes: [{ field: 'material', expected: f0.material, value: k.matB.id }], reason: MOTIVO, confirmAffected: [CR.filho] }), /corrija pela chapa-mãe/, 'direto no retalho');
    await falha(op(app, 'admin_correction', { itemId: CR.mae, changes: [{ field: 'location', expected: m0.location, value: 'A-01' }], reason: MOTIVO, confirmAffected: [CR.mae] }), /só para espessura/, 'campo fora da correção');
    igual(await mudancas(raw), antes, 'nada gravado nas recusas');
    const opId = oid('correcao');
    await op(app, 'admin_correction', { itemId: CR.mae, changes: ch, reason: MOTIVO, confirmAffected: [CR.filho, CR.mae] }, opId);
    for (const id of [CR.mae, CR.filho]) {
      const i = await item(app, id);
      igual([i.material, i.alloy, Number(i.thickness), Number(i.density)], ['Material Etapa2 B', 'Liga E2-B1', 8.456, 8], 'corrigido: ' + id);
    }
    const f = await item(app, CR.filho);
    igual([f.lot_id, f.parent_id, f.return_id, f.id, f.quantity, Number(f.width)], [f0.lot_id, f0.parent_id, f0.return_id, f0.id, f0.quantity, Number(f0.width)], 'vínculos, código, quantidade e medidas do retalho preservados');
    igual((await estado(app)).reservations.filter(r => r.item_id === CR.mae), res0, 'planos e cortes intactos');
    const linhas = await raw("SELECT item_id, field, kind, reason FROM item_changes WHERE operation_id=? AND field='material' ORDER BY item_id", [opId]);
    igual(linhas.map(r => [r.item_id, r.kind, r.reason]), [CR.mae, CR.filho].sort().map(id => [id, 'correcao_administrativa', MOTIVO]), 'auditoria individual em cada registro');
    ok((await estado(app)).events.find(e => e.operation_id === opId).description.includes('chapa e 1 retalho(s)'), 'movimentação descreve o alcance');
    await op(app, 'admin_correction', { itemId: CR.filho, changes: [{ field: 'width', expected: f.width, value: '450' }], reason: MOTIVO, confirmAffected: [CR.filho] });
    igual([Number((await item(app, CR.filho)).width), Number((await item(app, CR.mae)).width)], [450, Number(m0.width)], 'medida do retalho corrigida sem propagar');
    const c = await item(app, contorno.filho);
    await falha(op(app, 'admin_correction', { itemId: contorno.filho, changes: [{ field: 'height', expected: c.height, value: '10' }], reason: MOTIVO, confirmAffected: [contorno.filho] }), /contorno desenhado/, 'contorno nunca');
    // Sobra em conferência: um retalho novo nasceria fora da correção.
    const P = await entrada(app, k.cat, 3), RP = await reservar(app, P, 1, oid('PEND'), { expected: true });
    await op(app, 'cut', { reservationId: RP.id, confirmedBy: 'X' });
    const p0 = await item(app, P);
    await falha(op(app, 'admin_correction', { itemId: P, changes: [{ field: 'thickness', expected: p0.thickness, value: k.esp2.id }], reason: MOTIVO, confirmAffected: [P] }), /aguardando conferência/, 'sobra pendente');
    const rp = (await estado(app)).returns.find(r => r.reservation_id === RP.id);
    await op(app, 'receive_return', { returnId: rp.id, width: 300, height: 300, quantity: 1, location: 'B-05', destination: 'store', points: [] });
    const fp = (await estado(app)).items.find(i => i.return_id === rp.id);
    await op(app, 'admin_correction', { itemId: P, changes: [{ field: 'thickness', expected: p0.thickness, value: k.esp2.id }], reason: MOTIVO, confirmAffected: [P, fp.id] });
    igual([Number((await item(app, P)).thickness), Number((await item(app, fp.id)).thickness)], [8.456, 8.456], 'após a conferência: chapa e retalho novo corrigidos');
  });

  await teste(`${N}: etiqueta — versão nova só quando dados impressos mudam; troca registrada`, async () => {
    const s1 = await readLabelStatus(app, A);
    igual([s1.version, s1.pending], [3, true], 'gaveta e características físicas mudaram: versão 3 pendente');
    const so = await entrada(app, k.cat, 2);
    await edit(app, [{ itemId: so, field: 'characteristic', expected: '', value: 'fora da etiqueta' }]);
    await op(app, 'adjust_quantity', { itemId: so, expected: 2, quantity: 3, reason: MOTIVO });
    igual([(await readLabelStatus(app, so)).version, (await readLabelStatus(app, so)).pending], [1, false], 'característica e quantidade não mudam a etiqueta');
    await falha(op(app, 'label_replaced', { itemId: so }), /Não há etiqueta pendente/, 'troca sem pendência');
    await op(app, 'label_replaced', { itemId: A });
    const s2 = await readLabelStatus(app, A);
    igual([s2.version, s2.pending], [3, false], 'troca registrada: sem pendência');
    await falha(op(app, 'label_replaced', { itemId: A }), /Não há etiqueta pendente/, 'troca repetida');
    await edit(app, [{ itemId: A, field: 'location', expected: 'A-08', value: 'A-09' }]);
    igual([(await readLabelStatus(app, A)).version, (await readLabelStatus(app, A)).pending], [4, true], 'nova mudança: versão 4 pendente');
    ok((await readItemHistory(app, A)).events.some(e => e.type === 'label_replaced' && /versão 3/.test(e.description)), 'troca no histórico da chapa');
  });

  await teste(`${N}: data de utilização — gravada só na confirmação do corte (parcial, vários cortes, virada do dia)`, async () => {
    const real = clock.now;
    try {
      clock.now = () => new Date('2026-10-20T15:00:00.000Z');
      const X = await op(app, 'entry', { ...k.cat, nf: 'E2-USO', nfItem: '1', report: 'T', arrived: '2026-10-20', location: 'A-05', destination: 'store',
        quantity: 6, width: 1000, height: 2000, points: [], usageDate: '2026-12-01' }).then(r => r.itemId);
      igual((await item(app, X)).usage_date, null, 'entrada ignora data prevista');
      const R1 = await reservar(app, X, 2, oid('USO1'));
      igual((await item(app, X)).usage_date, null, 'reserva não preenche');
      await op(app, 'cancel_reservation', { reservationId: R1.id });
      igual((await item(app, X)).usage_date, null, 'cancelamento não preenche');
      const R2 = await reservar(app, X, 2, oid('USO2'), { expected: true });
      clock.now = () => new Date('2026-10-21T13:00:00.000Z');
      await op(app, 'cut', { reservationId: R2.id, confirmedBy: 'X' });
      igual([(await item(app, X)).usage_date, (await item(app, X)).quantity], ['2026-10-21', 4], 'corte parcial: data real da confirmação');
      const R3 = await reservar(app, X, 1, oid('USO3'));
      clock.now = () => new Date('2026-10-23T02:30:00.000Z');   // 22/10 23h30 em Brasília
      await op(app, 'cut', { reservationId: R3.id, confirmedBy: 'X' });
      igual((await item(app, X)).usage_date, '2026-10-22', 'segundo corte: data mais recente, no fuso de Brasília');
      const R4 = await reservar(app, X, 3, oid('USO4'));
      clock.now = () => new Date('2026-10-25T12:00:00.000Z');
      await op(app, 'cut', { reservationId: R4.id, confirmedBy: 'X' });
      igual([(await item(app, X)).usage_date, (await item(app, X)).quantity], ['2026-10-25', 0], 'corte final (consumida): data do último corte');
      const cuts = (await estado(app)).reservations.filter(r => r.item_id === X && r.status === 'cut').map(r => r.cut_at).sort();
      igual(cuts.map(dateInSaoPaulo), ['2026-10-21', '2026-10-22', '2026-10-25'], 'cada corte guarda a própria confirmação');
      const ret = (await estado(app)).returns.find(r => r.reservation_id === R2.id);
      await op(app, 'receive_return', { returnId: ret.id, width: 300, height: 300, quantity: 1, location: 'B-04', destination: 'store', points: [] });
      igual((await estado(app)).items.find(i => i.return_id === ret.id).usage_date, null, 'retalho nasce sem data de utilização');
    } finally { clock.now = real; }
    // Cortes antigos (sem a data gravada): calculada só a partir da confirmação registrada; sem corte, em branco.
    const s = await estado(app), comCorte = s.items.find(i => !i.usage_date && s.reservations.some(r => r.item_id === i.id && r.status === 'cut'));
    if (comCorte) {
      const u = usageDateFor(comCorte, s.reservations), ult = s.reservations.filter(r => r.item_id === comCorte.id && r.status === 'cut').map(r => r.cut_at).sort().pop();
      igual(u, { date: dateInSaoPaulo(ult), source: 'cortes registrados' }, 'corte antigo: data da confirmação registrada');
    }
    igual(usageDateFor({ id: 'SEM', usage_date: null }, s.reservations), { date: null, source: null }, 'sem corte: em branco');
    igual(usageDateFor({ id: 'G', usage_date: '2026-01-02' }, []), { date: '2026-01-02', source: 'registrada' }, 'gravada: ela mesma');
  });

  if (pg && q) await teste(`${N}: auditoria — conciliação considera ajustes auditados e não mascara divergências`, async () => {
    const a = await auditar(q);
    igual(a.violacoes, 0, 'sem violações depois de edições, ajustes e correções', a.verificacoes.filter(v => v.violacoes));
    const P = await entrada(app, k.cat, 5);
    await raw("UPDATE items SET quantity=quantity+1 WHERE id=?", [P]);                     // mudança sem registro
    const v1 = Object.fromEntries((await auditar(q)).verificacoes.map(x => [x.id, x.violacoes]));
    igual(v1.conciliacao_entrada, 1, 'quantidade alterada sem ajuste registrado é acusada');
    await raw("UPDATE items SET quantity=quantity-1 WHERE id=?", [P]);
    const L = (await item(app, P)).lot_id, opF = oid('falso');
    await raw("INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES(?,?,?,?,?,?,?)", [opF, opF, P, 'adjust_quantity', 'x', 'x', '2026-10-28T00:00:00Z']);
    await raw("INSERT INTO item_changes(id,operation_id,item_id,lot_id,field,scope,old_value,new_value,kind,affects_label,reason,actor,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [opF, opF, P, L, 'quantity', 'item', '5', '9', 'ajuste_quantidade', 0, MOTIVO, 'x', '2026-10-28T00:00:00Z']);
    const v2 = Object.fromEntries((await auditar(q)).verificacoes.map(x => [x.id, x.violacoes]));
    igual(v2.conciliacao_entrada, 1, 'ajuste registrado sem a mudança na quantidade é acusado');
  });

  await teste(`${N}: estado final íntegro (invariantes)`, async () => { await semViolacoes(app, N + ' etapa 2'); });
  return { A, CR };
}

// ---------- execução direta: PGlite + SQLite + permissões e consultas
if (principal) {
  mkdirSync(SAIDA, { recursive: true });
  console.log('saída desta execução:', SAIDA);
  const hashLinhaBase = sha256(LINHA_BASE);
  const usuario = (papeis) => ({ origem: 'teste-local', id: 'u', login: 'u@estoquechapas.invalid', nome: 'u', grupos: [], papeis });

  await teste('Permissões: operações da planilha negadas por padrão e por papel', async () => {
    const m = (papeis, acao) => podeExecutar(usuario(papeis), acao);
    igual(['edit_item', 'adjust_quantity', 'label_replaced', 'admin_correction'].map(a => m(['operacao'], a)), [true, true, true, false], 'operação: tudo menos correção administrativa');
    igual(m(['administracao'], 'admin_correction'), true, 'administração: correção administrativa');
    igual(['edit_item', 'adjust_quantity', 'admin_correction'].map(a => m(['cadastro'], a)), [false, false, false], 'cadastro: nenhuma');
    igual(['edit_item', 'admin_correction'].map(a => m(['acesso-total'], a)), [true, true], 'acesso total (perfis desligados)');
    igual(m(['operacao'], 'edit_lote_qualquer'), false, 'ação desconhecida negada');
  });

  const pg = await novoPglite();
  try {
    await aplicarMigracoes(pg.q, () => {});
    const r = await migrar(pg.q, copiaDescartavel(LINHA_BASE, 'base-etapa2-pg.sqlite').caminho, { log: () => {} });
    ok(r.resultado.startsWith('APROVADA'), 'linha de base migrada', r.resultado);
    const rawPg = async (sql, args = []) => { let n = 0; return (await pg.q.query(sql.replace(/\?/g, () => '$' + ++n), args)).rows; };
    const { A, CR } = await suiteEdicao('PG', pg.app, rawPg, { pg: true, q: pg.q });

    await teste('Consultas: permissões, histórico, impacto e etiquetas (rotas de leitura)', async () => {
      const u = (s) => new URL('http://127.0.0.1:3000/api/x?' + s);
      igual((await runQuery('history', u('itemId=' + A), null, pg.app)).status, 401, 'sem identidade: 401');
      igual((await runQuery('history', u('itemId=' + A), usuario([]), pg.app)).status, 403, 'sem papel de leitura: 403');
      const leitor = usuario(['operacao']);
      const c = await runQuery('history', u(`itemId=${A}&column=location`), leitor, pg.app);
      ok(c.status === 200 && c.body.changes.length >= 2 && c.body.changes.every(x => x.field === 'location'), 'histórico da célula', c.body);
      const h = await runQuery('history', u(`itemId=${A}`), leitor, pg.app);
      ok(h.status === 200 && h.body.events.length && h.body.label.pending === true, 'histórico da chapa com etiqueta', h.body.label);
      igual((await runQuery('history', u('itemId=NAO-EXISTE'), leitor, pg.app)).status, 404, 'chapa inexistente: 404');
      igual((await runQuery('history', u(`itemId=${A}&column=xx`), leitor, pg.app)).status, 400, 'coluna inválida: 400');
      igual((await runQuery('history', u(''), leitor, pg.app)).status, 400, 'sem itemId: 400');
      const i = await runQuery('impact', u(`itemId=${CR.mae}&fields=material,thickness&mode=correcao`), leitor, pg.app);
      ok(i.status === 200 && i.body.affected.length === 2 && i.body.requiresConfirmation, 'impacto da correção', i.body);
      igual((await runQuery('impact', u(`itemId=${A}&fields=location&mode=apagar`), leitor, pg.app)).status, 400, 'modo inválido: 400');
      const l = await runQuery('labels', u(''), leitor, pg.app);
      ok(l.status === 200 && l.body.labels.some(x => x.itemId === A && x.pending), 'etiquetas pendentes', l.body);
    });
  } finally { await pg.fechar(); }

  await teste('Banco sem a migração 0003 (como o estoque_chapas hoje): leitura e operações antigas funcionam; edição recusada sem gravar', async () => {
    const pg0 = await novoPglite();
    try {
      await pg0.q.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, file text NOT NULL, sha256 text NOT NULL, applied_at text NOT NULL)');
      for (const m of listarMigracoes().slice(0, 2)) await pg0.q.exec(m.sql);
      await migrar(pg0.q, copiaDescartavel(LINHA_BASE, 'base-etapa2-sem0003.sqlite').caminho, { log: () => {} });
      const s = await readInventory(pg0.app), alvo = s.items.find(i => i.status === 'stored' && i.quantity > 0);
      ok(s.items.length > 0, 'leitura do estoque funciona');
      const nEv = s.events.length;
      await falha(op(pg0.app, 'edit_item', { changes: [{ itemId: alvo.id, field: 'characteristic', expected: alvo.characteristic, value: 'x' }] }), new RegExp(AUDIT_UNAVAILABLE.slice(0, 40)), 'edição recusada com mensagem clara');
      const s2 = await readInventory(pg0.app);
      igual([s2.items.find(i => i.id === alvo.id), s2.events.length], [alvo, nEv], 'nada gravado (nem a chapa nem a movimentação)');
      const q = await runQuery('history', new URL('http://x/?itemId=' + alvo.id + '&column=nf'), usuario(['operacao']), pg0.app);
      ok(q.status === 503 && /atualização 0003 pendente/.test(q.body.error), 'consulta de histórico: aviso claro', q.body);
      const id = await entrada(pg0.app, { materialId: 'MAT_CARBON', alloyId: s.alloys.find(a => a.material_id === 'MAT_CARBON' && a.active).id,
        thicknessId: s.thicknesses.find(t => t.active).id, clientId: 'CLIENT_EMPRESA' }, 2);
      const R = await reservar(pg0.app, id, 1, oid('SEM0003'));
      await op(pg0.app, 'cut', { reservationId: R.id, confirmedBy: 'X' });
      ok((await readInventory(pg0.app)).items.find(i => i.id === id).usage_date, 'entrada, reserva e corte continuam (corte grava a data de utilização)');
    } finally { await pg0.fechar(); }
  });

  const sq = sqliteDescartavel(copiaDescartavel(LINHA_BASE, 'base-etapa2-sqlite.sqlite').caminho);
  try {
    aplicarAuditoriaSqlite(sq.conn);
    const rawSq = async (sql, args = []) => sq.conn.prepare(sql).all(...args);
    const rawSqExec = async (sql, args = []) => /^\s*select/i.test(sql) ? sq.conn.prepare(sql).all(...args) : (sq.conn.prepare(sql).run(...args), []);
    await suiteEdicao('SQLite', sq.app, rawSqExec);
    void rawSq;
  } finally { sq.fechar(); }

  await teste('linha de base intacta ao final', async () => { igual(sha256(LINHA_BASE), hashLinhaBase, 'SHA-256 da linha de base'); });
  const res = resultadosDosTestes(), falhas = res.filter(r => r.falha), total = res.reduce((a, r) => a + r.verificacoes, 0);
  writeFileSync(path.join(SAIDA, 'relatorio-edicao-servidor.json'), JSON.stringify({ quando: new Date().toISOString(), testes: res }, null, 2));
  console.log(`\nServidor da planilha (Etapa 2): ${res.length - falhas.length}/${res.length} testes aprovados, ${total} verificações.`);
  process.exitCode = falhas.length ? 1 : 0;
}
