// Suíte automatizada da Fase 2B. Uso (na pasta estoque-chapas-local):
//   node --import ./testes/resolver-ts.mjs testes/executar-testes.mjs [--origem-extra C:\copia1.sqlite ...]
// Bancos usados: SOMENTE novos e descartáveis — PGlite em memória (PostgreSQL 17 em WASM) e cópias SQLite em
// testes\saida\<execução>\. A linha de base é só copiada (SHA-256 conferido antes e depois).
// Limite honesto: PGlite tem UMA sessão; a concorrência aqui intercala as operações nos pontos de await
// (leituras prévias x lote), o que exercita as proteções do lote e o rollback, mas NÃO os bloqueios de linha
// entre sessões do PostgreSQL real. Esses estão em testes/pg-real.mjs (exige instância real).
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyOperation, friendlyError, readInventory } from '../app/api/inventory/service.ts';
import { unitWeight } from '../app/core.ts';
import { aplicarMigracoes, listarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar, verificarCaminhoOrigem } from '../scripts/pg/migrar-dados.mjs';
import { LINHA_BASE, SAIDA, USUARIO, copiaDescartavel, contagens, falha, igual, invariantes, novoPglite, ok, ordenar,
  pesoFisico, resultadosDosTestes, sha256, sqliteDescartavel, teste } from './apoio.mjs';

const principal = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;   // importado por pg-real.mjs: só exporta as suítes
const extras = principal ? process.argv.flatMap((a, i, l) => (a === '--origem-extra' ? [l[i + 1]] : [])) : [];
const hashLinhaBase = sha256(LINHA_BASE);
if (principal) { mkdirSync(SAIDA, { recursive: true }); console.log('saída desta execução:', SAIDA); }

// Executa uma operação pela mesma função usada pela rota HTTP; erros chegam como a rota os mostraria.
let seq = 0;
const opId = (p) => `teste-auto-${p}-${++seq}-${Math.random().toString(36).slice(2)}`;
async function op(app, action, campos = {}, operationId = opId(action)) {
  try { return await applyOperation(app, USUARIO, { ...campos, action, operationId }); }
  catch (e) { throw Object.assign(Error(friendlyError(e)), { original: String(e?.message) }); }
}
const estado = (app) => readInventory(app);
const item = (s, id) => s.items.find(i => i.id === id);

async function catalogos(app) {
  const s = await estado(app);
  const mat = s.materials.find(m => m.id === 'MAT_CARBON' && m.active);
  const lig = s.alloys.find(a => a.material_id === mat?.id && a.active);
  const esp = s.thicknesses.find(t => t.active);
  const cli = s.clients.find(c => c.id === 'CLIENT_EMPRESA' && c.active);
  ok(mat && lig && esp && cli, 'catálogos da linha de base presentes');
  return { materialId: mat.id, alloyId: lig.id, thicknessId: esp.id, clientId: cli.id };
}
async function entrada(app, cat, qtd, extra = {}) {
  const r = await op(app, 'entry', { ...cat, nf: 'TESTE-AUTO-' + seq, nfItem: '1', report: 'TESTE', arrived: '2026-10-25',
    location: 'A-07', destination: 'store', quantity: qtd, width: 1000, height: 2000, points: [], ...extra });
  ok(r.ok && r.itemId, 'entrada gravada'); return r.itemId;
}
async function reservar(app, itemId, qtd, plano, extra = {}) {
  await op(app, 'reserve', { itemId, quantity: qtd, plan: plano, destination: 'store', expected: false, productionOrders: 'OP-' + plano, ...extra });
  const r = (await estado(app)).reservations.filter(x => x.plan === plano);
  ok(r.length === 1, `reserva ${plano} única`); return r[0];
}
const semViolacoes = async (app, onde) => { const v = invariantes(await estado(app)); ok(v.length === 0, `invariantes (${onde})`, v.join(' | ')); };

// ===================== operações de negócio (iguais para os dois bancos)
async function suiteOperacoes(nome, app) {
  const cat = await catalogos(app);
  let itemId, unit, s0;

  await teste(`${nome}: entrada de chapas (estoque antes/depois)`, async () => {
    s0 = await estado(app);
    itemId = await entrada(app, cat, 5);
    const s1 = await estado(app), it = item(s1, itemId);
    igual([it.quantity, it.reserved, it.status, it.kind, it.location], [5, 0, 'stored', 'sheet', 'A-07'], 'item novo');
    const lot = s1.lots.find(l => l.id === it.lot_id);
    igual([lot.initial_qty, lot.owner, lot.client], [5, 'company', s1.clients.find(c => c.id === cat.clientId).name], 'lote / rastreio do cliente e NF');
    unit = unitWeight(it);
    ok(Math.abs(pesoFisico(s1) - pesoFisico(s0) - 5 * unit) < 1e-6, 'peso físico aumentou 5 × unitário');
    igual(contagens(s1).events - contagens(s0).events, 1, '1 evento de entrada');
    await semViolacoes(app, 'após entrada');
  });

  await teste(`${nome}: reserva, edição de OP e cancelamento devolvem a disponibilidade`, async () => {
    const r = await reservar(app, itemId, 2, `P1-${nome}`);
    igual(item(await estado(app), itemId).reserved, 2, 'reserved = 2 após reserva');
    await op(app, 'edit_reservation', { reservationId: r.id, productionOrders: 'OP-1, OP-2' });
    igual((await estado(app)).reservations.find(x => x.id === r.id).production_orders, 'OP-1, OP-2', 'OPs editadas');
    await op(app, 'cancel_reservation', { reservationId: r.id });
    const s = await estado(app), it = item(s, itemId);
    igual([it.quantity, it.reserved], [5, 0], 'cancelamento liberou as 2 chapas (disponível 5)');
    igual(s.reservations.find(x => x.id === r.id).status, 'cancelled', 'reserva cancelada');
    igual(s.events.filter(e => e.operation_id === 'cancel:' + r.id).length, 1, '1 evento cancel:<id>');
    await falha(op(app, 'cancel_reservation', { reservationId: r.id }), /Reserva não encontrada ou plano já finalizado/, 'cancelar de novo');
    await falha(op(app, 'edit_reservation', { reservationId: r.id, productionOrders: 'X' }), /Reserva não encontrada ou corte já confirmado/, 'editar cancelada');
    await semViolacoes(app, 'após cancelamento');
  });

  let cortada;
  await teste(`${nome}: corte consome a quantidade correta e cria a devolução`, async () => {
    cortada = await reservar(app, itemId, 3, `P2-${nome}`, { expected: true });
    await falha(op(app, 'reserve', { itemId, quantity: 3, plan: 'EXCESSO', destination: 'store' }), /Saldo indisponível/, 'reservar além do saldo');
    const antes = await estado(app);
    await falha(op(app, 'cut', { reservationId: cortada.id, confirmedBy: '' }), /Informe quem conferiu/, 'corte sem conferente');
    await op(app, 'cut', { reservationId: cortada.id, confirmedBy: 'Conferente Teste' });
    const s = await estado(app), it = item(s, itemId), res = s.reservations.find(x => x.id === cortada.id);
    igual([it.quantity, it.reserved], [2, 0], 'físico 5 → 2, reservado 3 → 0');
    igual([res.status, res.confirmed_by, !!res.cut_at], ['cut', 'Conferente Teste', true], 'reserva cortada');
    const ret = s.returns.find(t => t.reservation_id === cortada.id);
    igual([ret?.id, ret?.status, ret?.item_id], [cortada.id, 'pending', itemId], 'devolução pendente criada');
    ok(Math.abs(pesoFisico(antes) - pesoFisico(s) - 3 * unit) < 1e-6, 'peso físico caiu exatamente 3 × unitário');
    await falha(op(app, 'cut', { reservationId: cortada.id, confirmedBy: 'X' }), /Plano já confirmado ou não reservado/, 'cortar de novo');
    await semViolacoes(app, 'após corte');
  });

  await teste(`${nome}: reentrada de retalho preserva chapa-mãe, devolução e NF`, async () => {
    await falha(op(app, 'receive_return', { returnId: cortada.id, quantity: 1, width: 3000, height: 3000, location: 'A-08', destination: 'store' }),
      /área total da sobra não pode superar/, 'retalho maior que o cortado');
    const r = await op(app, 'receive_return', { returnId: cortada.id, quantity: 1, width: 500, height: 400, location: 'A-08', destination: 'store', note: 'TESTE' });
    const s = await estado(app), sobra = item(s, r.itemId), mae = item(s, itemId);
    igual([sobra.kind, sobra.parent_id, sobra.return_id, sobra.lot_id, sobra.quantity, sobra.material, sobra.thickness],
      ['remnant', itemId, cortada.id, mae.lot_id, 1, mae.material, mae.thickness], 'retalho vinculado à chapa, devolução e lote/NF');
    igual(s.returns.find(t => t.id === cortada.id).status, 'received', 'devolução recebida');
    igual(s.events.filter(e => e.operation_id === 'return:' + cortada.id).length, 1, '1 evento return:<id>');
    await falha(op(app, 'receive_return', { returnId: cortada.id, quantity: 1, width: 10, height: 10, location: 'A-08', destination: 'store' }), /Conferência já concluída/, 'receber de novo');
    // O retalho pode ser reservado e cortado como qualquer item.
    const rr = await reservar(app, r.itemId, 1, `P-SOBRA-${nome}`);
    await op(app, 'cut', { reservationId: rr.id, confirmedBy: 'Conferente Teste' });
    await op(app, 'no_return', { returnId: rr.id, note: 'sem sobra útil' });
    const s2 = await estado(app);
    igual([item(s2, r.itemId).quantity, s2.returns.find(t => t.id === rr.id).status], [0, 'none'], 'retalho consumido, sem nova sobra');
    await falha(op(app, 'no_return', { returnId: rr.id, note: 'x' }), /Conferência já concluída/, 'sem sobra de novo');
    await semViolacoes(app, 'após reentrada');
  });

  await teste(`${nome}: material de cliente para devolução (não reservável) e devolução física`, async () => {
    const outro = await op(app, 'catalog_save', { entity: 'client', name: `Cliente Teste ${nome}`, owner: 'client' });
    ok(outro.ok, 'cliente criado');
    const cli = (await estado(app)).clients.find(c => c.name === `Cliente Teste ${nome}`);
    const id = await entrada(app, { ...cat, clientId: cli.id }, 2, { destination: 'return', location: 'B-02' });
    await falha(op(app, 'reserve', { itemId: id, quantity: 1, plan: 'NAO', destination: 'store' }), /Saldo indisponível/, 'reservar material a devolver');
    await falha(op(app, 'ship', { itemId: id, delivery: '' }), /Informe a entrega/, 'devolução sem entrega');
    await op(app, 'ship', { itemId: id, delivery: 'Transportadora Teste' });
    igual(item(await estado(app), id).status, 'returned', 'item devolvido');
    await falha(op(app, 'ship', { itemId: id, delivery: 'X' }), /Material não liberado para devolução/, 'devolver de novo');
    await semViolacoes(app, 'após devolução física');
  });

  await teste(`${nome}: idempotência por operationId`, async () => {
    const antes = contagens(await estado(app)), mesmo = opId('repetida');
    const a = await op(app, 'reserve', { itemId, quantity: 1, plan: `P-IDEM-${nome}`, destination: 'store' }, mesmo);
    const b = await op(app, 'reserve', { itemId, quantity: 1, plan: `P-IDEM-${nome}`, destination: 'store' }, mesmo);
    ok(a.ok && !a.repeated && b.repeated, 'segunda chamada respondida como repetida');
    const depois = contagens(await estado(app));
    igual([depois.reservations - antes.reservations, depois.events - antes.events], [1, 1], 'só 1 reserva e 1 evento');
    await semViolacoes(app, 'após idempotência');
  });

  await teste(`${nome}: cadastros, duplicidade e inativação`, async () => {
    await falha(op(app, 'catalog_save', { entity: 'client', name: `cliente teste ${nome}`.toUpperCase(), owner: 'client' }), /Já existe um cadastro/, 'cliente duplicado (caixa diferente)');
    await falha(op(app, 'catalog_save', { entity: 'thickness', value: (await estado(app)).thicknesses[0].value }), /Já existe um cadastro/, 'espessura duplicada');
    const lig = (await estado(app)).alloys.find(a => a.id === cat.alloyId);
    await falha(op(app, 'catalog_save', { entity: 'alloy', materialId: lig.material_id, name: lig.name }), /Já existe um cadastro/, 'liga duplicada no mesmo material');
    await op(app, 'catalog_save', { entity: 'material', name: `Material Teste ${nome}`, density: '2,5' });
    const mat = (await estado(app)).materials.find(m => m.name === `Material Teste ${nome}`);
    igual(mat.density, 2.5, 'densidade com vírgula convertida');
    const cli = (await estado(app)).clients.find(c => c.name === `Cliente Teste ${nome}`);
    await op(app, 'catalog_toggle', { entity: 'client', id: cli.id, active: false });
    igual((await estado(app)).clients.find(c => c.id === cli.id).active, 0, 'cliente inativado');
    await falha(entrada(app, { ...cat, clientId: cli.id }, 1), /cliente \/ proprietário ativo/, 'entrada com cliente inativo');
    await falha(op(app, 'entry', { ...cat, nf: 'X', nfItem: '1', arrived: '25/10/2026', location: 'A-01', destination: 'store', quantity: 1, width: 1, height: 1 }), /Data de entrada inválida/, 'data inválida');
    await falha(op(app, 'entry', { ...cat, nf: '', nfItem: '1', arrived: '2026-10-25', location: 'A-01', destination: 'store', quantity: 1, width: 1, height: 1 }), /Preencha os campos obrigatórios/, 'NF vazia');
    await falha(op(app, 'reserve', { itemId, quantity: 1.5, plan: 'X', destination: 'store' }), /Quantidade inválida/, 'quantidade fracionada');
    await falha(op(app, 'xyz', {}), /Operação inválida/, 'operação desconhecida');
    await semViolacoes(app, 'após cadastros');
  });
}

// ===================== rollback explícito na camada de dados
async function suiteRollback(nome, app) {
  const cat = await catalogos(app);
  const id = await entrada(app, cat, 4);
  const evento = (await estado(app)).events.find(e => e.item_id === id);

  await teste(`${nome}: rollback — UNIQUE no último comando desfaz os anteriores`, async () => {
    const antes = await estado(app);
    await falha(app.batch([
      app.prepare('UPDATE items SET reserved=reserved+1 WHERE id=?').bind(id),
      app.prepare("INSERT INTO lots(id,client,owner,nf,nf_item,report,arrived,initial_qty,created) VALUES('LOTE-RB','x','company','x','1','x','2026-10-25',1,'2026-10-25')"),
      app.prepare("INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES('EV-RB',?, '', 't','d','a','2026-10-25')").bind(evento.operation_id),
    ]), /CONSTRAINT/, 'lote com operation_id repetido');
    const depois = await estado(app);
    igual(item(depois, id).reserved, 0, 'UPDATE desfeito');
    ok(!depois.lots.some(l => l.id === 'LOTE-RB'), 'INSERT desfeito');
    igual(contagens(depois), contagens(antes), 'contagens idênticas');
  });

  await teste(`${nome}: rollback — expect(1) não atendido desfaz o lote`, async () => {
    const antes = await estado(app);
    await falha(app.batch([
      app.prepare("INSERT INTO lots(id,client,owner,nf,nf_item,report,arrived,initial_qty,created) VALUES('LOTE-RB2','x','company','x','1','x','2026-10-25',1,'2026-10-25')"),
      app.prepare("UPDATE items SET reserved=reserved+1 WHERE id=? AND status='returned'").bind(id).expect(1),
    ]), /Registro alterado por outra operação/, 'expect(1) com 0 linhas');
    igual(contagens(await estado(app)), contagens(antes), 'nada gravado');
  });

  await teste(`${nome}: rollback — CHECK de quantidades (reservado > físico)`, async () => {
    const antes = await estado(app);
    await falha(app.batch([
      app.prepare('UPDATE items SET reserved=reserved+2 WHERE id=?').bind(id),
      app.prepare('UPDATE items SET reserved=reserved+3 WHERE id=?').bind(id),
    ]), /CONSTRAINT/, 'reserved 5 > quantity 4');
    igual(item(await estado(app), id).reserved, 0, 'primeiro UPDATE também desfeito');
    igual(contagens(await estado(app)), contagens(antes), 'nada gravado');
  });

  await teste(`${nome}: rollback — FK inexistente`, async () => {
    await falha(app.batch([
      app.prepare("INSERT INTO reservations(id,item_id,plan,quantity,expected,destination,status,created) VALUES('RES-FK','NAO-EXISTE','x',1,0,'store','reserved','2026-10-25')"),
    ]), /CONSTRAINT/, 'reserva para item inexistente');
    ok(!(await estado(app)).reservations.some(r => r.id === 'RES-FK'), 'nada gravado');
  });

  await teste(`${nome}: banco continua utilizável após os rollbacks`, async () => {
    await reservar(app, id, 1, `P-POS-RB-${nome}`);
    igual(item(await estado(app), id).reserved, 1, 'reserva normal funciona');
    await semViolacoes(app, 'após rollbacks');
  });
}

// ===================== concorrência (operações simultâneas intercaladas nos awaits)
async function suiteConcorrencia(nome, app) {
  const cat = await catalogos(app);
  const N = 10;
  const tipoRecusa = (e) => (/O registro mudou/.test(e.message) ? 'lote' : 'validação');
  async function simultaneas(chamadas) {
    const r = await Promise.allSettled(chamadas.map(f => f()));
    return { ok: r.filter(x => x.status === 'fulfilled').map(x => x.value), recusas: r.filter(x => x.status === 'rejected').map(x => x.reason) };
  }
  const relatorio = {};

  for (const [cen, acoes] of [
    ['C1 corte duplo', (R) => [() => op(app, 'cut', { reservationId: R.id, confirmedBy: 'A' }), () => op(app, 'cut', { reservationId: R.id, confirmedBy: 'B' })]],
    ['C2 cancelamento duplo', (R) => [() => op(app, 'cancel_reservation', { reservationId: R.id }), () => op(app, 'cancel_reservation', { reservationId: R.id })]],
    ['C3 cancelamento x corte', (R) => [() => op(app, 'cancel_reservation', { reservationId: R.id }), () => op(app, 'cut', { reservationId: R.id, confirmedBy: 'A' })]],
  ]) {
    await teste(`${nome}: ${cen} (${N}×)`, async () => {
      const id = await entrada(app, cat, N), s0 = await estado(app), unit = unitWeight(item(s0, id));
      let cortes = 0; const recusas = { lote: 0, 'validação': 0 };
      for (let k = 1; k <= N; k++) {
        const R = await reservar(app, id, 1, `${cen}-${nome}-${k}`);
        const r = await simultaneas(acoes(R));
        ok(r.ok.length === 1 && r.recusas.length === 1, `#${k}: exatamente 1 sucesso e 1 recusa`, r.recusas.map(e => e.message));
        for (const e of r.recusas) recusas[tipoRecusa(e)]++;
        if ((await estado(app)).reservations.find(x => x.id === R.id).status === 'cut') cortes++;
      }
      const s1 = await estado(app), it = item(s1, id);
      igual([it.quantity, it.reserved], [N - cortes, 0], 'físico = N − cortes; reservado 0');
      igual(s1.returns.filter(t => t.item_id === id).length, cortes, 'uma devolução por corte');
      ok(Math.abs(pesoFisico(s0) - pesoFisico(s1) - cortes * unit) < 1e-6, 'peso coerente com os cortes');
      if (cen.startsWith('C1')) igual(cortes, N, 'todas cortadas uma única vez');
      if (cen.startsWith('C2')) igual(cortes, 0, 'nenhum corte');
      relatorio[cen] = { cortes, recusas };
      await semViolacoes(app, cen);
    });
  }

  await teste(`${nome}: C4 ${N} reservas simultâneas para 5 chapas`, async () => {
    const id = await entrada(app, cat, 5);
    const r = await simultaneas(Array.from({ length: N }, (_, k) => () => op(app, 'reserve', { itemId: id, quantity: 1, plan: `C4-${nome}-${k}`, destination: 'store' })));
    const s = await estado(app);
    igual([r.ok.length, r.recusas.length], [5, 5], '5 aceitas e 5 recusadas');
    igual(s.reservations.filter(x => x.plan.startsWith(`C4-${nome}-`)).length, 5, 'só 5 reservas gravadas (nenhuma órfã)');
    igual(item(s, id).reserved, 5, 'reserved = 5 (sem excesso)');
    relatorio.C4 = { recusas: r.recusas.map(tipoRecusa) };
    await semViolacoes(app, 'C4');
  });

  await teste(`${nome}: C5 mesmo operationId 3× simultâneo (${N}×)`, async () => {
    const id = await entrada(app, cat, N); let rollbacks = 0;
    for (let k = 1; k <= N; k++) {
      const mesmo = opId('C5'), c = { itemId: id, quantity: 1, plan: `C5-${nome}-${k}`, destination: 'store' };
      const r = await simultaneas([0, 1, 2].map(() => () => op(app, 'reserve', c, mesmo)));
      const efetivos = r.ok.filter(x => !x.repeated).length;
      rollbacks += r.recusas.filter(e => /O registro mudou/.test(e.message)).length;
      igual([(await estado(app)).reservations.filter(x => x.plan === c.plan).length, efetivos], [1, 1], `#${k}: 1 reserva efetiva`);
    }
    igual(item(await estado(app), id).reserved, N, 'reserved = N');
    relatorio.C5 = { rollbacks_pelo_evento_unico: rollbacks };
    await semViolacoes(app, 'C5');
  });

  await teste(`${nome}: C6 reentrada dupla e devolução física dupla`, async () => {
    const id = await entrada(app, cat, 2), R = await reservar(app, id, 1, `C6-${nome}`, { expected: true });
    await op(app, 'cut', { reservationId: R.id, confirmedBy: 'A' });
    const c = { returnId: R.id, quantity: 1, width: 100, height: 100, location: 'A-09', destination: 'store' };
    const r = await simultaneas([() => op(app, 'receive_return', c), () => op(app, 'receive_return', c), () => op(app, 'no_return', { returnId: R.id, note: 'x' })]);
    ok(r.ok.length === 1 && r.recusas.length === 2, 'só uma conferência aceita', r.recusas.map(e => e.message));
    const s = await estado(app);
    ok(s.items.filter(i => i.return_id === R.id).length <= 1, 'no máximo 1 retalho por devolução');
    const cli = (await estado(app)).clients.find(x => x.owner === 'client' && x.active) ?? null;
    if (cli) {
      const d = await entrada(app, { ...cat, clientId: cli.id }, 1, { destination: 'return' });
      const r2 = await simultaneas([() => op(app, 'ship', { itemId: d, delivery: 'A' }), () => op(app, 'ship', { itemId: d, delivery: 'B' })]);
      ok(r2.ok.length === 1 && r2.recusas.length === 1, 'só uma devolução física', r2.recusas.map(e => e.message));
      igual((await estado(app)).events.filter(e => e.operation_id === 'ship:' + d).length, 1, '1 evento ship:<id>');
    }
    await semViolacoes(app, 'C6');
  });
  return relatorio;
}

// ===================== migração (PostgreSQL)
async function suiteMigracao() {
  const pg = await novoPglite();
  const copia = copiaDescartavel(LINHA_BASE, 'base-para-migracao.sqlite');
  try {
    await teste('PG: migrações de esquema aplicadas uma única vez', async () => {
      const a = await aplicarMigracoes(pg.q, () => {}), b = await aplicarMigracoes(pg.q, () => {});
      igual([a.length, b.length], [listarMigracoes().length, 0], 'primeira aplica tudo, segunda nada');
      const t = (await pg.q.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public'")).rows[0].n;
      igual(t, 11, '9 tabelas + item_changes (0003) + schema_migrations');
    });
    await teste('PG: recusa origem em caminho protegido', async () => {
      for (const p of [LINHA_BASE, 'C:\\Projetos\\estoque-chapas-demo\\.wrangler\\state\\x.sqlite', 'C:\\Projetos\\estoque-chapas-demo\\teste-cancelamento\\banco-teste.sqlite'])
        ok((() => { try { verificarCaminhoOrigem(p); return false; } catch (e) { return /recusada|inexistente/.test(e.message); } })(), 'recusou ' + p);
    });
    let r1;
    await teste('PG: migração da linha de base aprovada e conferida', async () => {
      r1 = await migrar(pg.q, copia.caminho, { log: () => {} });
      ok(r1.resultado.startsWith('APROVADA'), r1.resultado, r1.divergencias);
      igual(r1.destino_resumo, r1.origem_resumo, 'resumo destino = origem');
      igual(Object.values(r1.inseridas).reduce((a, b) => a + b, 0), Object.values(r1.origem_resumo.contagens).reduce((a, b) => a + b, 0), 'todas as linhas inseridas');
      igual(r1.origem_sha256, hashLinhaBase, 'cópia idêntica à linha de base');
      igual(r1.origem_sha256_depois, r1.origem_sha256, 'origem não mudou');
    });
    await teste('PG: segunda execução não duplica nada (idempotente)', async () => {
      const r2 = await migrar(pg.q, copia.caminho, { log: () => {} });
      ok(r2.resultado.startsWith('APROVADA'), r2.resultado, r2.divergencias);
      igual(Object.values(r2.inseridas).reduce((a, b) => a + b, 0), 0, '0 inseridas');
      igual(r2.puladas, r1.inseridas, 'todas puladas');
      const v = await migrar(pg.q, copia.caminho, { somenteVerificar: true, log: () => {} });
      ok(v.resultado.startsWith('APROVADA'), 'modo somente-verificar aprovado', v.resultado);
    });
    await teste('PG: conferência detecta destino adulterado e faz ROLLBACK', async () => {
      const alvo = (await pg.q.query('SELECT id, quantity FROM items ORDER BY id LIMIT 1')).rows[0];
      await pg.q.query('UPDATE items SET location = location || $1 WHERE id = $2', ['-ADULTERADO', alvo.id]);
      await pg.q.query("INSERT INTO lots(id,client,owner,nf,nf_item,report,arrived,initial_qty,created) VALUES('LOTE-EXTRA','x','company','x','1','x','2026-10-25',1,'2026-10-25')");
      const r = await migrar(pg.q, copia.caminho, { log: () => {} });
      ok(r.resultado.startsWith('REPROVADA'), 'reprovada', r.resultado);
      ok(r.divergencias.some(d => d.includes(alvo.id) && d.includes('diferente')), 'apontou a linha alterada', r.divergencias);
      ok(r.divergencias.some(d => d.includes('LOTE-EXTRA') && d.includes('só no destino')), 'apontou a linha extra', r.divergencias);
      await pg.q.query("DELETE FROM lots WHERE id='LOTE-EXTRA'");
      await pg.q.query('UPDATE items SET location = replace(location, $1, $2) WHERE id = $3', ['-ADULTERADO', '', alvo.id]);
      ok((await migrar(pg.q, copia.caminho, { somenteVerificar: true, log: () => {} })).resultado.startsWith('APROVADA'), 'aprovada após desfazer a adulteração');
    });
    await teste('PG: leitura da API idêntica à do SQLite de origem (tipos e valores)', async () => {
      const sq = sqliteDescartavel(copiaDescartavel(LINHA_BASE, 'base-paridade.sqlite').caminho);
      try {
        const a = await readInventory(sq.app), b = await readInventory(pg.app);
        for (const k of Object.keys(a)) igual(ordenar(b[k]), ordenar(a[k]), `GET ${k} igual`);
        igual(JSON.stringify(b.lots), JSON.stringify(a.lots), 'mesma ordem (created DESC)');
      } finally { sq.fechar(); }
    });
    for (const extra of extras) {
      await teste(`PG: migração de origem extra ${path.basename(extra)}`, async () => {
        const pg2 = await novoPglite();
        try {
          await aplicarMigracoes(pg2.q, () => {});
          const c = copiaDescartavel(extra, 'extra-' + path.basename(extra));
          const r = await migrar(pg2.q, c.caminho, { permitirAvisos: true, log: () => {} });
          writeFileSync(path.join(SAIDA, 'relatorio-' + path.basename(extra) + '.json'), JSON.stringify(r, null, 2));
          console.log(`       resumo: ${JSON.stringify(r.origem_resumo)} | avisos: ${r.avisos_origem.length}`);
          for (const a of r.avisos_origem.slice(0, 10)) console.log('       aviso: ' + a);
          ok(r.resultado.startsWith('APROVADA'), r.resultado, [...r.erros_origem, ...r.divergencias].slice(0, 10));
          igual(r.destino_resumo, r.origem_resumo, 'resumo destino = origem');
          const v = invariantes(await readInventory(pg2.app));
          console.log(`       invariantes no destino: ${v.length} violação(ões)${v.length ? ' — ' + v.slice(0, 5).join(' | ') : ''}`);
          // Origem sem avisos de invariantes precisa chegar ao destino sem nenhuma violação.
          if (r.avisos_origem.length === 0) igual(v.length, 0, 'destino sem violações');
        } finally { await pg2.fechar(); }
      });
    }
    return pg;
  } catch (e) { await pg.fechar(); throw e; }
}

export { suiteOperacoes, suiteRollback, suiteConcorrencia, catalogos, entrada, reservar, op, semViolacoes };

// ===================== execução
if (principal) {
const relatorio = { quando: new Date().toISOString(), saida: SAIDA, linha_base_sha256: hashLinhaBase };
const pg = await suiteMigracao();
await suiteOperacoes('PG', pg.app);
await suiteRollback('PG', pg.app);
relatorio.concorrencia_pg = await suiteConcorrencia('PG', pg.app);
await teste('PG: estado final íntegro (invariantes + SQL)', async () => {
  await semViolacoes(pg.app, 'final PG');
  const r = (await pg.q.query(`SELECT (SELECT count(*) FROM items i WHERE i.reserved <> COALESCE((SELECT sum(quantity) FROM reservations r WHERE r.item_id=i.id AND r.status='reserved'),0))::int AS reserved_divergente,
    (SELECT count(*) FROM (SELECT operation_id FROM events GROUP BY 1 HAVING count(*)>1) x)::int AS ops_repetidos`)).rows[0];
  igual(r, { reserved_divergente: 0, ops_repetidos: 0 }, 'conferência SQL');
});
await teste('PG: histórico de movimentações só de inclusão (UPDATE, DELETE e TRUNCATE recusados)', async () => {
  const n = (await pg.q.query('SELECT count(*)::int n FROM events')).rows[0].n, op = (await pg.q.query('SELECT operation_id FROM events LIMIT 1')).rows[0].operation_id;
  for (const sql of ["UPDATE events SET actor='outra pessoa'", 'DELETE FROM events WHERE operation_id=$1', 'TRUNCATE events']) {
    const e = await pg.q.query(sql, sql.includes('$1') ? [op] : []).then(() => null, e => e);
    ok(e && e.code === '42501' && /não pode ser alterado nem apagado/.test(e.message), 'recusado: ' + sql, e?.message ?? 'ACEITO');
  }
  igual((await pg.q.query('SELECT count(*)::int n FROM events')).rows[0].n, n, 'nenhuma movimentação mudou');
});
await pg.fechar();

const sq = sqliteDescartavel(copiaDescartavel(LINHA_BASE, 'base-sqlite.sqlite').caminho);
await suiteOperacoes('SQLite', sq.app);
await suiteRollback('SQLite', sq.app);
relatorio.concorrencia_sqlite = await suiteConcorrencia('SQLite', sq.app);
sq.fechar();

await teste('linha de base intacta ao final', async () => { igual(sha256(LINHA_BASE), hashLinhaBase, 'SHA-256 da linha de base'); });

const res = resultadosDosTestes(), falhas = res.filter(r => r.falha);
relatorio.testes = res.map(r => ({ nome: r.nome, ok: !r.falha, verificacoes: r.verificacoes, ms: r.ms, falha: r.falha?.split('\n')[0] }));
writeFileSync(path.join(SAIDA, 'relatorio-testes.json'), JSON.stringify(relatorio, null, 2));
console.log('\nconcorrência (recusas por tipo):', JSON.stringify({ pg: relatorio.concorrencia_pg, sqlite: relatorio.concorrencia_sqlite }));
console.log(`\n${res.length - falhas.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações. Relatório: ${path.join(SAIDA, 'relatorio-testes.json')}`);
process.exitCode = falhas.length ? 1 : 0;
}
