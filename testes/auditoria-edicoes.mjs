// Etapa 1 — auditoria de edições (migração 0003 / SQLite 0005) e consultas do histórico por célula.
// Bancos: SOMENTE novos e descartáveis — PGlite em memória e cópia SQLite da linha de base em testes\saida\<execução>\.
// Uso: node --import ./testes/resolver-ts.mjs testes/auditoria-edicoes.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readInventory } from '../app/api/inventory/service.ts';
import { COLUMN_FIELDS, readCellHistory, readItemHistory } from '../app/api/inventory/history.ts';
import { aplicarMigracoes, listarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { auditar } from '../scripts/pg/auditoria-integridade.mjs';
import { LINHA_BASE, SAIDA, aplicarAuditoriaSqlite, copiaDescartavel, falha, igual, novoPglite, ok, resultadosDosTestes,
  sha256, sqliteDescartavel, teste } from './apoio.mjs';
import { catalogos, entrada, op, reservar } from './executar-testes.mjs';

mkdirSync(SAIDA, { recursive: true });
console.log('saída desta execução:', SAIDA);
const hashLinhaBase = sha256(LINHA_BASE);
const TABELAS_ANTIGAS = ['lots', 'items', 'reservations', 'returns', 'events', 'catalog_clients', 'catalog_materials', 'catalog_alloys', 'catalog_thicknesses'];
const AGORA = () => new Date().toISOString();
let seq = 0;
const nid = (p) => `${p}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;

// Adaptadores mínimos: o mesmo teste grava/lê nos dois bancos com SQL de "?".
function pgAdaptador(pg) {
  const pos = (sql) => { let n = 0; return sql.replace(/\?/g, () => '$' + ++n); };
  return { nome: 'PG', app: pg.app,
    exec: async (sql, args = []) => (await pg.q.query(pos(sql), args)).rowCount,
    linhas: async (sql, args = []) => (await pg.q.query(pos(sql), args)).rows,
    erroImutavel: (e) => e?.code === '42501' && /não pode ser alterado nem apagado/.test(e.message),
    erroRegra: (e) => ['23514', '23505', '23503', '23502'].includes(e?.code) };
}
function sqliteAdaptador(sq) {
  return { nome: 'SQLite', app: sq.app,
    exec: async (sql, args = []) => Number(sq.conn.prepare(sql).run(...args).changes),
    linhas: async (sql, args = []) => sq.conn.prepare(sql).all(...args),
    erroImutavel: (e) => /histórico de edições não pode ser alterado nem apagado/.test(e?.message ?? ''),
    erroRegra: (e) => /constraint failed/i.test(e?.message ?? '') };
}

const INSERE = 'INSERT INTO item_changes(id,operation_id,item_id,lot_id,field,scope,old_value,new_value,kind,affects_label,reason,actor,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)';
const linha = (o) => [o.id ?? nid('IC'), o.operation_id, o.item_id, o.lot_id, o.field, o.scope ?? 'item', o.old_value ?? null, o.new_value ?? null,
  o.kind ?? 'edicao', o.affects_label ?? 0, o.reason ?? null, o.actor ?? 'teste-automatizado@estoquechapas.invalid', o.created ?? AGORA()];
// Grava como a Etapa 2 fará: a movimentação e as linhas de auditoria com o mesmo operation_id.
async function registrar(db, operation_id, item_id, descricao, linhas) {
  await db.exec('INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES(?,?,?,?,?,?,?)',
    [nid('EV'), operation_id, item_id, 'edit_item', descricao, 'teste-automatizado@estoquechapas.invalid', linhas[0].created ?? AGORA()]);
  for (const l of linhas) await db.exec(INSERE, linha({ operation_id, ...l }));
}

async function suite(db) {
  const N = db.nome;
  const cat = await catalogos(db.app);
  // Chapa com retalho no MESMO lote (o retalho herda o lote da chapa-mãe): base para as correções de lote.
  const mae = await entrada(db.app, cat, 3);
  const R = await reservar(db.app, mae, 1, 'ETAPA1-' + N, { expected: true });
  await op(db.app, 'cut', { reservationId: R.id, confirmedBy: 'Conferente Etapa 1' });
  const ret = (await readInventory(db.app)).returns.find(r => r.reservation_id === R.id);
  await op(db.app, 'receive_return', { returnId: ret.id, width: 500, height: 400, quantity: 1, location: 'B-02', destination: 'store', points: [] });
  const s = await readInventory(db.app);
  const chapa = s.items.find(i => i.id === mae), retalho = s.items.find(i => i.parent_id === mae);
  const outra = s.items.find(i => i.lot_id !== chapa.lot_id && i.status === 'stored');
  ok(chapa && retalho && outra && retalho.lot_id === chapa.lot_id, `${N}: chapa, retalho do mesmo lote e outra chapa disponíveis`);

  await teste(`${N}: estrutura da tabela item_changes (colunas, índices e gatilhos)`, async () => {
    const cols = N === 'PG'
      ? (await db.linhas("SELECT column_name AS n FROM information_schema.columns WHERE table_name='item_changes' ORDER BY ordinal_position")).map(r => r.n)
      : (await db.linhas("SELECT name AS n FROM pragma_table_info('item_changes') ORDER BY cid")).map(r => r.n);
    igual(cols, ['id', 'operation_id', 'item_id', 'lot_id', 'field', 'scope', 'old_value', 'new_value', 'kind', 'affects_label', 'reason', 'actor', 'created'], 'colunas');
    const idx = N === 'PG'
      ? (await db.linhas("SELECT indexname AS n FROM pg_indexes WHERE tablename='item_changes' ORDER BY 1")).map(r => r.n)
      : (await db.linhas("SELECT name AS n FROM sqlite_master WHERE type='index' AND tbl_name='item_changes' AND name LIKE 'idx_%' ORDER BY 1")).map(r => r.n);
    for (const n of ['idx_item_changes_item_field', 'idx_item_changes_lot_field', 'idx_item_changes_operation']) ok(idx.includes(n), 'índice ' + n, idx);
    const trg = N === 'PG'
      ? (await db.linhas("SELECT tgname AS n FROM pg_trigger WHERE tgrelid='item_changes'::regclass AND NOT tgisinternal ORDER BY 1")).map(r => r.n)
      : (await db.linhas("SELECT name AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='item_changes' ORDER BY 1")).map(r => r.n);
    igual(trg, N === 'PG' ? ['item_changes_sem_truncate', 'item_changes_somente_inclusao'] : ['item_changes_somente_inclusao_delete', 'item_changes_somente_inclusao_update'], 'gatilhos');
  });

  const opLote = nid('lote'), opGaveta = nid('gaveta'), opAjuste = nid('ajuste'), opCorrecao = nid('correcao');
  await teste(`${N}: registros válidos aceitos (edição, correção de lote, ajuste e correção administrativa)`, async () => {
    await registrar(db, opGaveta, chapa.id, 'Edição na planilha · Gaveta: A-07 → A-08', [
      { item_id: chapa.id, lot_id: chapa.lot_id, field: 'location', old_value: 'A-07', new_value: 'A-08', affects_label: 1, created: '2026-10-28T10:00:00.000Z' }]);
    // Correção de lote: uma linha para CADA item do lote (chapa original e retalho), mesmo operation_id.
    await registrar(db, opLote, chapa.id, 'Correção do lote · NF', [chapa, retalho].map(i => (
      { item_id: i.id, lot_id: i.lot_id, field: 'nf', scope: 'lote', old_value: 'NF-ERRADA', new_value: 'NF-CERTA', affects_label: 1, created: '2026-10-28T11:00:00.000Z' })));
    await registrar(db, opAjuste, chapa.id, 'Ajuste de inventário · Qtd 2 → 3', [
      { item_id: chapa.id, lot_id: chapa.lot_id, field: 'quantity', old_value: '2', new_value: '3', kind: 'ajuste_quantidade', reason: 'Inventário físico de 28/10', created: '2026-10-28T12:00:00.000Z' }]);
    // Como a operação real (Etapa 2): o ajuste registrado acompanha a mudança da quantidade (a conciliação confere os dois).
    await db.exec('UPDATE items SET quantity=3 WHERE id=? AND quantity=2', [chapa.id]);
    await registrar(db, opCorrecao, outra.id, 'Correção administrativa · Liga', [
      { item_id: outra.id, lot_id: outra.lot_id, field: 'alloy', old_value: 'SAE 1020', new_value: 'SAE 1045', kind: 'correcao_administrativa', reason: 'Certificado do fornecedor corrigido', affects_label: 1, created: '2026-10-28T13:00:00.000Z' }]);
    igual((await db.linhas('SELECT count(*) AS n FROM item_changes'))[0].n * 1, 5, '5 linhas gravadas');
  });

  await teste(`${N}: regras do banco recusam registros indevidos`, async () => {
    const base = { operation_id: nid('regra'), item_id: outra.id, lot_id: outra.lot_id, field: 'location', old_value: 'A-01', new_value: 'A-02' };
    const casos = [
      ['campo fora da lista (usage_date)', { field: 'usage_date', old_value: null, new_value: '2026-10-28' }],
      ['campo de identificação (id)', { field: 'id' }], ['vínculo de origem (parent_id)', { field: 'parent_id' }], ['contorno (points)', { field: 'points' }],
      ['campo de lote com escopo de item', { field: 'nf' }], ['campo de item com escopo de lote', { scope: 'lote' }],
      ['quantidade sem ser ajuste', { field: 'quantity', old_value: '1', new_value: '2' }],
      ['ajuste em outro campo', { kind: 'ajuste_quantidade', reason: 'Inventário físico de 28/10' }],
      ['ajuste sem justificativa', { field: 'quantity', kind: 'ajuste_quantidade', old_value: '1', new_value: '2' }],
      ['ajuste com justificativa curta', { field: 'quantity', kind: 'ajuste_quantidade', old_value: '1', new_value: '2', reason: 'inventário' }],
      ['correção administrativa sem justificativa', { kind: 'correcao_administrativa', reason: '   ' }],
      ['tipo inexistente', { kind: 'exclusao' }], ['valor igual ao anterior', { new_value: 'A-01' }], ['valores nulos iguais', { old_value: null, new_value: null }],
      ['affects_label inválido', { affects_label: 2 }], ['usuário vazio', { actor: '  ' }],
      ['item inexistente', { item_id: 'NAO-EXISTE' }], ['lote inexistente', { lot_id: 'NAO-EXISTE' }],
    ];
    const antes = (await db.linhas('SELECT count(*) AS n FROM item_changes'))[0].n * 1;
    for (const [nome, extra] of casos) {
      const e = await db.exec(INSERE, linha({ ...base, ...extra })).then(() => null, x => x);
      ok(e && db.erroRegra(e), 'recusado: ' + nome, e?.message ?? 'ACEITO');
    }
    const dup = await db.exec(INSERE, linha({ operation_id: opGaveta, item_id: chapa.id, lot_id: chapa.lot_id, field: 'location', old_value: 'X', new_value: 'Y' })).then(() => null, x => x);
    ok(dup && db.erroRegra(dup), 'recusado: mesmo campo duas vezes na mesma operação', dup?.message ?? 'ACEITO');
    igual((await db.linhas('SELECT count(*) AS n FROM item_changes'))[0].n * 1, antes, 'nenhuma linha indevida gravada');
  });

  await teste(`${N}: histórico de edições é só de inclusão (UPDATE, DELETE${N === 'PG' ? ' e TRUNCATE' : ' e DELETE total'} recusados)`, async () => {
    const antes = await db.linhas('SELECT * FROM item_changes ORDER BY id');
    const tentativas = ["UPDATE item_changes SET actor='outra pessoa'", "UPDATE item_changes SET new_value='A-09' WHERE operation_id=?",
      'DELETE FROM item_changes WHERE operation_id=?', 'DELETE FROM item_changes', ...(N === 'PG' ? ['TRUNCATE item_changes'] : [])];
    for (const sql of tentativas) {
      const e = await db.exec(sql, sql.includes('?') ? [opGaveta] : []).then(() => null, x => x);
      ok(e && db.erroImutavel(e), 'recusado: ' + sql, e?.message ?? 'ACEITO');
    }
    igual(await db.linhas('SELECT * FROM item_changes ORDER BY id'), antes, 'histórico de edições intacto');
  });

  await teste(`${N}: histórico por célula — pelo identificador da chapa e pela coluna`, async () => {
    const g = await readCellHistory(db.app, chapa.id, 'location');
    igual(g.changes.map(c => [c.field, c.oldValue, c.newValue, c.kind, c.affectsLabel]), [['location', 'A-07', 'A-08', 'edicao', true]], 'gaveta da chapa');
    igual(g.changes[0].eventDescription, 'Edição na planilha · Gaveta: A-07 → A-08', 'descrição da movimentação vinculada');
    ok(g.changes[0].actor && g.changes[0].created === '2026-10-28T10:00:00.000Z', 'usuário e data e hora');
    igual((await readCellHistory(db.app, retalho.id, 'location')).changes.length, 0, 'a gaveta da chapa não aparece no retalho (campo do item)');
    igual((await readCellHistory(db.app, outra.id, 'location')).changes.length, 0, 'nem em outra chapa');
    const q = await readCellHistory(db.app, chapa.id, 'quantity');
    igual(q.changes.map(c => [c.kind, c.oldValue, c.newValue, c.reason]), [['ajuste_quantidade', '2', '3', 'Inventário físico de 28/10']], 'ajuste com justificativa');
    const kg = await readCellHistory(db.app, chapa.id, 'kg');
    igual(kg.changes.map(c => c.field), ['quantity'], 'peso mostra o que mudou o peso (ajuste de quantidade), não a gaveta');
    igual((await readCellHistory(db.app, chapa.id, 'usage_date')).changes, [], 'data de utilização: somente leitura, sem edições');
    const a = await readCellHistory(db.app, outra.id, 'alloy');
    igual(a.changes.map(c => [c.kind, c.reason]), [['correcao_administrativa', 'Certificado do fornecedor corrigido']], 'correção administrativa com justificativa');
  });

  await teste(`${N}: campos do lote — uma entrada por correção, com as chapas e retalhos afetados`, async () => {
    for (const alvo of [chapa, retalho]) {
      const h = await readCellHistory(db.app, alvo.id, 'nf');
      igual(h.changes.length, 1, 'uma entrada (não uma por item) em ' + alvo.id);
      const c = h.changes[0];
      igual([c.scope, c.oldValue, c.newValue], ['lote', 'NF-ERRADA', 'NF-CERTA'], 'valores da correção');
      igual([...c.affectedItems].sort(), [chapa.id, retalho.id].sort(), 'identifica a chapa original e o retalho');
    }
    igual((await readCellHistory(db.app, outra.id, 'nf')).changes.length, 0, 'outro lote não é afetado');
  });

  await teste(`${N}: histórico completo da chapa (edições + movimentações existentes) e erros de consulta`, async () => {
    const h = await readItemHistory(db.app, chapa.id);
    igual(h.changes.map(c => c.field).sort(), ['location', 'nf', 'quantity'], 'edições do item e do lote');
    ok(h.events.some(e => e.type === 'entry') && h.events.some(e => e.type === 'cut'), 'movimentações antigas (entrada e corte) aparecem como estão');
    igual(h.changes.map(c => c.created), [...h.changes.map(c => c.created)].sort().reverse(), 'mais recente primeiro');
    await falha(readCellHistory(db.app, chapa.id, 'coluna_inexistente'), /Coluna inválida/, 'coluna desconhecida');
    await falha(readCellHistory(db.app, 'NAO-EXISTE', 'location'), /Material não encontrado/, 'chapa inexistente');
    ok(Object.keys(COLUMN_FIELDS).length === 14, 'as 14 colunas da planilha têm consulta de histórico', Object.keys(COLUMN_FIELDS));
  });
}

// ---------- PostgreSQL (PGlite): migração aplicada SOBRE um banco já com dados, sem alterá-los
const fotografar = async (q) => Object.fromEntries(await Promise.all(TABELAS_ANTIGAS.map(async t =>
  [t, (await q.query(`SELECT * FROM ${t} ORDER BY id`)).rows])));
const pg = await novoPglite();
try {
  await teste('PG: 0003 aplicada sobre banco com dados — nenhuma linha antiga muda, segunda execução pula', async () => {
    const todas = listarMigracoes();
    igual(todas.map(m => m.arquivo), ['0001_esquema_inicial.sql', '0002_historico_somente_inclusao.sql', '0003_auditoria_edicoes.sql'], 'migrações em ordem');
    // Banco "como o estoque_chapas hoje": 0001 + 0002 e dados migrados da linha de base.
    await pg.q.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, file text NOT NULL, sha256 text NOT NULL, applied_at text NOT NULL)');
    for (const m of todas.slice(0, 2)) { await pg.q.exec(m.sql); await pg.q.query('INSERT INTO schema_migrations VALUES($1,$2,$3,$4)', [m.versao, m.arquivo, m.sha256, AGORA()]); }
    const r = await migrar(pg.q, copiaDescartavel(LINHA_BASE, 'base-etapa1-pg.sqlite').caminho, { log: () => {} });
    ok(r.resultado.startsWith('APROVADA'), 'dados da linha de base migrados', r.resultado);
    const antes = await fotografar(pg.q);
    igual(await aplicarMigracoes(pg.q, () => {}), ['0003_auditoria_edicoes.sql'], 'só a 0003 aplicada');
    igual(await aplicarMigracoes(pg.q, () => {}), [], 'segunda execução não aplica nada');
    igual(await fotografar(pg.q), antes, 'as 9 tabelas existentes idênticas, linha por linha');
    igual((await pg.q.query('SELECT count(*)::int n FROM item_changes')).rows[0].n, 0, 'item_changes nasce vazia');
    const a = await auditar(pg.q);
    igual(a.violacoes, 0, 'auditoria de integridade sem violações (com as verificações de edições)');
    ok(a.verificacoes.some(v => v.id === 'edicao_com_movimentacao'), 'auditoria inclui as verificações da 0003');
  });
  await suite(pgAdaptador(pg));
  await teste('PG: auditoria de integridade após os registros de teste', async () => {
    const a = await auditar(pg.q);
    igual(a.violacoes, 0, 'sem violações', a.verificacoes.filter(v => v.violacoes));
  });
  await teste('PG: auditoria detecta edição sem movimentação e edição com lote errado', async () => {
    const it = (await pg.q.query("SELECT id, lot_id FROM items WHERE parent_id IS NULL ORDER BY id LIMIT 1")).rows[0];
    const outroLote = (await pg.q.query('SELECT id FROM lots WHERE id <> $1 LIMIT 1', [it.lot_id])).rows[0].id;
    // Último teste do PGlite (banco descartado em seguida): a linha fica gravada porque o histórico não aceita DELETE.
    await pg.q.query("INSERT INTO item_changes(id,operation_id,item_id,lot_id,field,scope,old_value,new_value,kind,affects_label,reason,actor,created) VALUES('ORFA','op-sem-evento',$1,$2,'location','item','A','B','edicao',0,NULL,'x','2026-10-28')", [it.id, outroLote]);
    const v = Object.fromEntries((await auditar(pg.q)).verificacoes.map(x => [x.id, x.violacoes]));
    igual([v.edicao_com_movimentacao, v.edicao_lote_coerente], [1, 1], 'as duas violações apontadas');
  });
} finally { await pg.fechar(); }

// ---------- SQLite (cópia descartável da linha de base + 0005)
const copia = copiaDescartavel(LINHA_BASE, 'base-etapa1-sqlite.sqlite');
const sq = sqliteDescartavel(copia.caminho);
try {
  await teste('SQLite: 0005 aplicada sobre a cópia — nenhuma linha antiga muda', async () => {
    const foto = () => Object.fromEntries(TABELAS_ANTIGAS.map(t => [t, sq.conn.prepare(`SELECT * FROM ${t} ORDER BY id`).all()]));
    const antes = foto();
    aplicarAuditoriaSqlite(sq.conn);
    igual(foto(), antes, 'as 9 tabelas existentes idênticas, linha por linha');
    igual(sq.conn.prepare('SELECT count(*) AS n FROM item_changes').get().n, 0, 'item_changes nasce vazia');
  });
  await suite(sqliteAdaptador(sq));
} finally { sq.fechar(); }

await teste('linha de base intacta ao final', async () => { igual(sha256(LINHA_BASE), hashLinhaBase, 'SHA-256 da linha de base'); });

const res = resultadosDosTestes(), falhas = res.filter(r => r.falha);
const total = res.reduce((a, r) => a + r.verificacoes, 0);
writeFileSync(path.join(SAIDA, 'relatorio-auditoria-edicoes.json'), JSON.stringify({ quando: AGORA(), testes: res }, null, 2));
console.log(`\nAuditoria de edições (Etapa 1): ${res.length - falhas.length}/${res.length} testes aprovados, ${total} verificações.`);
process.exitCode = falhas.length ? 1 : 0;
