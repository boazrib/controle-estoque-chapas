// Testes complementares contra um PostgreSQL REAL de testes (mesmas travas de pg-real.mjs):
// exige ESTOQUE_CHAPAS_PG_TESTE=confirmo, banco cujo nome termina em "_teste" e trabalha num SCHEMA novo
// (ec_extra_<data>), apagado no fim (use --manter para conservar). Nunca toca outros schemas.
// Cobre o que pg-real.mjs não cobre: leitura coerente durante gravações, várias instâncias do app
// (processos separados), carga mista aleatória, falha de conexão no meio da transação e tempo limite.
// Uso:
//   . scripts\pg-dev\env.ps1 -papel estoque_chapas_teste_owner -banco estoque_chapas_teste
//   $env:ESTOQUE_CHAPAS_PG_TESTE = 'confirmo'
//   node --import ./testes/resolver-ts.mjs testes/pg-real-extra.mjs [--manter] [--so <trecho do nome>]
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createPgDatabase, executorFor } from '../lib/db/postgres.ts';
import { readInventory } from '../app/api/inventory/service.ts';
import { dePg, destinoSeguro } from '../scripts/pg/conexao.mjs';
import { aplicarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { auditar, VERIFICACOES } from '../scripts/pg/auditoria-integridade.mjs';
import { LINHA_BASE, RAIZ, SAIDA, copiaDescartavel, igual, invariantes, ok, resultadosDosTestes, sha256, teste } from './apoio.mjs';
import { catalogos, entrada, reservar, op, semViolacoes } from './executar-testes.mjs';

if (process.env.ESTOQUE_CHAPAS_PG_TESTE !== 'confirmo') throw Error('Defina ESTOQUE_CHAPAS_PG_TESTE=confirmo (este teste GRAVA no banco de testes).');
if (!process.env.DATABASE_URL && !process.env.PGHOST) throw Error('Defina DATABASE_URL do banco de TESTES.');
const schema = 'ec_extra_' + new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const manter = process.argv.includes('--manter');
const so = process.argv.includes('--so') ? process.argv[process.argv.indexOf('--so') + 1] : null;
const conexao = { connectionString: process.env.DATABASE_URL || undefined, options: `-c search_path=${schema}`, application_name: 'estoque-chapas-teste-extra' };
mkdirSync(SAIDA, { recursive: true });
console.log('destino:', destinoSeguro(), '| schema:', schema);

const admin = new pg.Client(conexao);
await admin.connect();
const info = (await admin.query('SELECT current_database() AS banco, current_user AS usuario, version() AS versao')).rows[0];
if (!/_teste$/.test(info.banco)) { await admin.end(); throw Error(`Recusado: o banco "${info.banco}" não termina em _teste.`); }
await admin.query(`CREATE SCHEMA ${schema}`);
const pool = new pg.Pool({ ...conexao, max: 10 });
pool.on('error', e => console.error('pool:', e.message));
const app = createPgDatabase(executorFor(() => pool));
const relatorio = { schema, banco: info.banco, usuario: info.usuario, versao: info.versao };
const quer = (nome) => !so || nome.includes(so);

// Conferência por SQL, numa única consulta (um só snapshot): independe de readInventory.
async function conferenciaSql(q = admin) {
  return (await q.query(`SELECT
    (SELECT count(*) FROM items i WHERE i.reserved <> COALESCE((SELECT sum(quantity) FROM reservations r WHERE r.item_id=i.id AND r.status='reserved'),0))::int AS reserved_divergente,
    (SELECT count(*) FROM (SELECT operation_id FROM events GROUP BY 1 HAVING count(*)>1) x)::int AS ops_repetidos,
    (SELECT count(*) FROM reservations r WHERE r.status='cut' AND NOT EXISTS (SELECT 1 FROM returns t WHERE t.reservation_id=r.id))::int AS corte_sem_devolucao,
    (SELECT count(*) FROM returns t JOIN reservations r ON r.id=t.reservation_id WHERE r.status<>'cut')::int AS devolucao_sem_corte,
    (SELECT count(*) FROM items WHERE quantity < reserved OR reserved < 0)::int AS quantidade_invalida`)).rows[0];
}
const LIMPO = { reserved_divergente: 0, ops_repetidos: 0, corte_sem_devolucao: 0, devolucao_sem_corte: 0, quantidade_invalida: 0 };

try {
  const q = dePg(admin);
  await aplicarMigracoes(q, () => {});
  const r = await migrar(q, copiaDescartavel(LINHA_BASE, 'base-pg-real-extra.sqlite').caminho, { log: () => {} });
  if (!r.resultado.startsWith('APROVADA')) throw Error('preparação: migração da linha de base ' + r.resultado);
  const cat = await catalogos(app);

  if (quer('leitura coerente')) await teste('PG real extra: leitura coerente (GET) durante cortes simultâneos', async () => {
    const N = 200, id = await entrada(app, cat, N), reservas = [];
    for (let k = 0; k < N; k++) reservas.push(await reservar(app, id, 1, 'LEIT-' + k));
    let leituras = 0, incoerentes = 0, exemplo = null, fim = false;
    // 3 leitores contínuos (como 3 telas abertas) enquanto 4 "operadores" cortam sem pausa.
    const leitores = Array.from({ length: 3 }, async () => {
      while (!fim) {
        const s = await readInventory(app); leituras++;
        const v = invariantes(s);
        if (v.length) { incoerentes++; exemplo ??= v.slice(0, 3); }
      }
    });
    const fila = [...reservas];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let R; (R = fila.shift());) await op(app, 'cut', { reservationId: R.id, confirmedBy: 'L' });
    }));
    fim = true; await Promise.all(leitores);
    relatorio.leitura_coerente = { leituras, incoerentes, exemplo };
    console.log(`       leituras: ${leituras}, incoerentes: ${incoerentes}${exemplo ? ' — ex.: ' + exemplo.join(' | ') : ''}`);
    ok(leituras >= 5, 'houve leituras durante os cortes', leituras);
    igual(incoerentes, 0, 'nenhuma leitura incoerente');
    igual(await conferenciaSql(), LIMPO, 'conferência SQL');
  });

  // ---------- várias instâncias do app (processos separados, cada um com seu pool)
  let nTarefa = 0;
  const tarefa = (action, campos) => ({ ...campos, action, operationId: `extra-${action}-${++nTarefa}-${Math.random().toString(36).slice(2)}` });
  const embaralhar = (l) => { const a = [...l]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  async function processos(listas, conc = 3) {
    return Promise.all(listas.map((lista, k) => new Promise((resolve, reject) => {
      const arq = path.join(SAIDA, `tarefas-${schema}-${Date.now()}-${k}.json`);
      writeFileSync(arq, JSON.stringify(lista));
      const filho = spawn(process.execPath, ['--import', './testes/resolver-ts.mjs', 'testes/pg-real-processo.mjs', schema, arq, String(conc)], { cwd: RAIZ, env: process.env });
      let saida = '', erro = '';
      filho.stdout.on('data', d => (saida += d)); filho.stderr.on('data', d => (erro += d));
      filho.on('close', c => (c === 0 ? resolve(JSON.parse(saida)) : reject(Error(`processo ${k} saiu com ${c}: ${erro.slice(0, 500)}`))));
    })));
  }
  const estado = () => readInventory(app);

  if (quer('instâncias')) await teste('PG real extra: M1 4 instâncias reservam a mesma chapa (40 pedidos para 20 chapas)', async () => {
    const id = await entrada(app, cat, 20);
    const r = (await processos([0, 1, 2, 3].map(p => Array.from({ length: 10 }, (_, k) => tarefa('reserve', { itemId: id, quantity: 1, plan: `M1-${p}-${k}`, destination: 'store' })))))
      .flatMap(x => x.resultados);
    const s = await estado(), it = s.items.find(i => i.id === id);
    igual([r.filter(x => x.ok).length, r.filter(x => !x.ok).length], [20, 20], '20 aceitas e 20 recusadas');
    ok(r.filter(x => !x.ok).every(x => /Saldo indisponível|O registro mudou/.test(x.erro)), 'recusas com a mensagem esperada', [...new Set(r.filter(x => !x.ok).map(x => x.erro))]);
    igual([it.quantity, it.reserved, s.reservations.filter(x => x.item_id === id).length], [20, 20, 20], 'físico 20, reservado 20, 20 reservas');
    igual(await conferenciaSql(), LIMPO, 'conferência SQL');
  });

  if (quer('instâncias')) await teste('PG real extra: M2 4 instâncias cortam e cancelam as mesmas 30 reservas', async () => {
    const id = await entrada(app, cat, 30), reservas = [];
    for (let k = 0; k < 30; k++) reservas.push(await reservar(app, id, 1, 'M2-' + k));
    const listas = [0, 1, 2, 3].map(() => embaralhar(reservas.map(R => Math.random() < 0.5
      ? tarefa('cut', { reservationId: R.id, confirmedBy: 'M2' }) : tarefa('cancel_reservation', { reservationId: R.id }))));
    const r = (await processos(listas)).flatMap(x => x.resultados);
    const s = await estado(), it = s.items.find(i => i.id === id);
    const desfechos = reservas.map(R => r.filter(x => x.ok && x.reservationId === R.id).length);
    ok(desfechos.every(n => n === 1), 'cada reserva teve exatamente 1 desfecho aceito', desfechos);
    const cortadas = s.reservations.filter(x => x.item_id === id && x.status === 'cut').length;
    igual(cortadas + s.reservations.filter(x => x.item_id === id && x.status === 'cancelled').length, 30, 'todas finalizadas');
    igual(cortadas, r.filter(x => x.ok && x.action === 'cut').length, 'cortes gravados = cortes aceitos');
    igual([it.quantity, it.reserved], [30 - cortadas, 0], 'físico = 30 − cortes; reservado 0');
    igual(s.returns.filter(t => t.item_id === id).length, cortadas, 'uma devolução por corte');
    igual(s.events.filter(e => reservas.some(R => e.operation_id === 'cut:' + R.id || e.operation_id === 'cancel:' + R.id)).length, 30, '30 eventos de desfecho');
    relatorio.M2 = { cortadas, canceladas: 30 - cortadas, tentativas: r.length };
    igual(await conferenciaSql(), LIMPO, 'conferência SQL');
  });

  if (quer('instâncias')) await teste('PG real extra: M3 4 instâncias repetem as mesmas 10 entradas (mesmo operationId)', async () => {
    const antes = (await estado()).lots.length;
    const base = Array.from({ length: 10 }, (_, k) => tarefa('entry', { ...cat, nf: 'M3-' + k, nfItem: '1', report: 'M3', arrived: '2026-10-25', location: 'A-07', destination: 'store', quantity: 1, width: 1000, height: 2000, points: [] }));
    const r = (await processos([0, 1, 2, 3].map(() => embaralhar(base)))).flatMap(x => x.resultados);
    const s = await estado();
    igual(s.lots.length - antes, 10, 'exatamente 10 lotes novos');
    igual(r.filter(x => x.ok && !x.repeated).length, 10, '10 gravações efetivas');
    ok(r.filter(x => !x.ok).every(x => /O registro mudou/.test(x.erro)), 'as demais: repetidas ou recusadas pelo operation_id único', [...new Set(r.filter(x => !x.ok).map(x => x.erro))]);
    igual(await conferenciaSql(), LIMPO, 'conferência SQL');
  });

  // ---------- carga mista aleatória com contabilidade fechada
  if (quer('carga')) await teste('PG real extra: X1 carga mista aleatória (8 operadores, 600 operações)', async () => {
    const cli = (await estado()).clients.find(c => c.owner === 'client' && c.active)
      ?? (await op(app, 'catalog_save', { entity: 'client', name: 'Cliente Carga', owner: 'client' }), (await estado()).clients.find(c => c.name === 'Cliente Carga'));
    const loja = [await entrada(app, cat, 15), await entrada(app, cat, 15), await entrada(app, cat, 15)];
    const devolver = [];
    for (let k = 0; k < 12; k++) devolver.push(await entrada(app, { ...cat, clientId: cli.id }, 1, { destination: 'return', location: 'B-02' }));
    const inicial = new Map(loja.map(id => [id, 15]));
    const sucessos = {}, falhas = {}, s0 = await estado();
    const evAntes = s0.events.length;
    let restantes = 600;
    const sorteio = (l) => l[Math.floor(Math.random() * l.length)];
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (restantes-- > 0) {
        const s = await estado();
        const ativas = s.reservations.filter(r => r.status === 'reserved'), pend = s.returns.filter(t => ['pending', 'not_expected'].includes(t.status));
        const lojaAgora = s.items.filter(i => inicial.has(i.id)).map(i => i.id);
        const opcoes = [
          ['reserve', () => ({ itemId: sorteio(lojaAgora), quantity: 1 + Math.floor(Math.random() * 2), plan: 'X1-' + Math.random().toString(36).slice(2, 8), destination: 'store', expected: Math.random() < 0.5 })],
          ...(ativas.length ? [['cut', () => ({ reservationId: sorteio(ativas).id, confirmedBy: 'X1' })], ['cancel_reservation', () => ({ reservationId: sorteio(ativas).id })],
            ['edit_reservation', () => ({ reservationId: sorteio(ativas).id, productionOrders: 'OP-' + Math.floor(Math.random() * 99) })]] : []),
          ...(pend.length ? [['receive_return', () => ({ returnId: sorteio(pend).id, quantity: 1, width: 100, height: 100, location: 'A-09', destination: 'store' })], ['no_return', () => ({ returnId: sorteio(pend).id, note: 'X1' })]] : []),
          ['ship', () => ({ itemId: sorteio(devolver), delivery: 'X1' })],
        ];
        const [acao, campos] = sorteio(opcoes);
        try {
          const r = await op(app, acao, campos());
          sucessos[acao] = (sucessos[acao] || 0) + 1;
          if (acao === 'receive_return') inicial.set(r.itemId, 1);   // retalho novo: entra na contabilidade
        } catch (e) {
          falhas[acao] = (falhas[acao] || 0) + 1;
          ok(/Saldo indisponível|O registro mudou|já|não encontrada|não liberado|Conferência já concluída/.test(e.message), 'recusa esperada (' + acao + ')', e.message);
        }
      }
    }));
    const s = await estado();
    relatorio.X1 = { sucessos, falhas };
    console.log(`       sucessos: ${JSON.stringify(sucessos)} | recusas: ${JSON.stringify(falhas)}`);
    igual(s.events.length - evAntes, Object.values(sucessos).reduce((a, b) => a + b, 0), '1 evento por operação aceita');
    for (const [acao, n] of Object.entries(sucessos))
      igual(s.events.filter(e => e.type === acao).length - s0.events.filter(e => e.type === acao).length, n, `eventos ${acao}`);
    for (const [id, qtd] of inicial) {
      const cortado = s.reservations.filter(r => r.item_id === id && r.status === 'cut').reduce((a, r) => a + r.quantity, 0);
      igual(s.items.find(i => i.id === id).quantity, qtd - cortado, `físico de ${id} = inicial − cortes`);
    }
    igual(s.items.filter(i => devolver.includes(i.id) && i.status === 'returned').length, sucessos.ship || 0, 'devoluções físicas = aceitas');
    igual(invariantes(s), [], 'invariantes');
    igual(await conferenciaSql(), LIMPO, 'conferência SQL');
  });

  // ---------- falhas no meio da operação
  async function esperarBloqueado(prefixo) {
    for (let t = 0; t < 100; t++) {
      const r = (await admin.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1`, [prefixo + '%'])).rows;
      if (r.length) return r[0].pid;
      await new Promise(x => setTimeout(x, 50));
    }
    throw Error('nenhuma sessão ficou esperando o bloqueio');
  }
  async function travarItem(id) {
    const c = new pg.Client(conexao); await c.connect();
    await c.query('BEGIN'); await c.query('SELECT id FROM items WHERE id=$1 FOR UPDATE', [id]);
    return { liberar: async () => { await c.query('COMMIT'); await c.end(); } };
  }
  async function semRastroDoCorte(R, id, qtd, msg) {
    const s = await estado(), res = s.reservations.find(x => x.id === R.id), it = s.items.find(i => i.id === id);
    igual([res.status, res.cut_at, res.confirmed_by], ['reserved', null, null], msg + ': reserva intacta (1º UPDATE desfeito)');
    igual([it.quantity, it.reserved], [qtd, 1], msg + ': item intacto');
    igual([s.events.some(e => e.operation_id === 'cut:' + R.id), s.returns.some(t => t.id === R.id)], [false, false], msg + ': sem evento e sem devolução');
  }

  if (quer('falha')) await teste('PG real extra: F1 conexão derrubada no meio do corte (depois do 1º UPDATE) não deixa nada pela metade', async () => {
    const id = await entrada(app, cat, 3), R = await reservar(app, id, 1, 'F1');
    const trava = await travarItem(id);
    const corte = op(app, 'cut', { reservationId: R.id, confirmedBy: 'F1' }).then(() => null, e => e);
    const pid = await esperarBloqueado('UPDATE items');    // o UPDATE da reserva já rodou; o do item espera a trava
    igual((await admin.query('SELECT pg_terminate_backend($1) AS ok', [pid])).rows[0].ok, true, 'sessão do app derrubada pelo servidor');
    const erro = await corte;
    ok(erro, 'o corte falhou');
    ok(/^Falha de comunicação com o banco de dados/.test(erro.message), 'mensagem amigável de conexão', erro.message);
    relatorio.F1 = { mensagem: erro?.message, original: erro?.original };
    console.log(`       mensagem ao usuário: ${erro?.message}`);
    await trava.liberar();
    await semRastroDoCorte(R, id, 3, 'após queda');
    await op(app, 'cut', { reservationId: R.id, confirmedBy: 'F1' });   // o pool se recupera
    const it = (await estado()).items.find(i => i.id === id);
    igual([it.quantity, it.reserved], [2, 0], 'corte repetido depois funciona');
    igual(await conferenciaSql(), LIMPO, 'conferência SQL');
  });

  if (quer('falha')) await teste('PG real extra: F2 tempo limite do comando durante espera por bloqueio desfaz tudo', async () => {
    const pool2 = new pg.Pool({ ...conexao, max: 2, statement_timeout: 500 });
    const app2 = createPgDatabase(executorFor(() => pool2));
    try {
      const id = await entrada(app, cat, 3), R = await reservar(app, id, 1, 'F2');
      const trava = await travarItem(id);
      const t0 = Date.now(), erro = await op(app2, 'cut', { reservationId: R.id, confirmedBy: 'F2' }).then(() => null, e => e);
      await trava.liberar();
      ok(erro && Date.now() - t0 >= 450, 'o corte desistiu por tempo limite', erro?.message);
      ok(/demorou a responder.*nada foi gravado/.test(erro.message), 'mensagem amigável de tempo limite', erro.message);
      relatorio.F2 = { mensagem: erro?.message, original: erro?.original };
      console.log(`       mensagem ao usuário: ${erro?.message}`);
      await semRastroDoCorte(R, id, 3, 'após tempo limite');
      await op(app2, 'cut', { reservationId: R.id, confirmedBy: 'F2' });
      igual((await estado()).items.find(i => i.id === id).quantity, 2, 'corte repetido depois funciona');
    } finally { await pool2.end(); }
  });

  if (quer('deadlock')) await teste('PG real extra: D1 deadlock forçado é detectado e o lote é repetido automaticamente', async () => {
    const a = await entrada(app, cat, 3), b = await entrada(app, cat, 3);
    // Executor que conta transações e erros de deadlock (40P01) — o contador pg_stat_database é gravado com atraso.
    const base = executorFor(() => pool), contagem = { transacoes: 0, deadlocks: 0 };
    const appContado = createPgDatabase({ query: base.query, transaction: async (fn) => {
      contagem.transacoes++;
      try { return await base.transaction(fn); } catch (e) { if (e?.code === '40P01') contagem.deadlocks++; throw e; }
    } });
    const lote = (x, y) => appContado.batch([
      appContado.prepare('UPDATE items SET reserved=reserved+1 WHERE id=?').bind(x).expect(1),
      appContado.prepare('SELECT pg_sleep(0.3)'),
      appContado.prepare('UPDATE items SET reserved=reserved+1 WHERE id=?').bind(y).expect(1),
    ]);
    const r = await Promise.allSettled([lote(a, b), lote(b, a)]);
    igual(r.map(x => x.status), ['fulfilled', 'fulfilled'], 'os dois lotes terminaram', r.map(x => x.reason?.message));
    relatorio.D1 = contagem;
    igual(contagem, { transacoes: 3, deadlocks: 1 }, '1 deadlock detectado pelo servidor e 1 nova tentativa');
    const s = await estado();
    igual([s.items.find(i => i.id === a).reserved, s.items.find(i => i.id === b).reserved], [2, 2], 'cada lote aplicado exatamente uma vez');
    // Desfaz a reserva artificial (não há reservas para ela) para manter as invariantes do schema.
    await app.batch([app.prepare('UPDATE items SET reserved=0 WHERE id IN (?,?)').bind(a, b)]);
    igual(await conferenciaSql(), LIMPO, 'conferência SQL');
  });

  // ---------- auditoria de integridade (scripts/pg/auditoria-integridade.mjs)
  if (quer('auditoria')) await teste('PG real extra: A1 auditoria de integridade sem violações após toda a carga', async () => {
    const r = await auditar(dePg(admin));
    relatorio.A1 = { contagens: r.contagens, violacoes: r.violacoes };
    console.log(`       contagens auditadas: ${JSON.stringify(r.contagens)}`);
    ok(r.contagens.events > 500, 'auditoria sobre um volume relevante de movimentações', r.contagens);
    igual(r.verificacoes.filter(v => v.violacoes).map(v => [v.id, v.exemplos.slice(0, 3)]), [], 'nenhuma violação');
  });

  if (quer('auditoria')) await teste('PG real extra: A2 auditoria detecta cada tipo de adulteração (desfeita com ROLLBACK)', async () => {
    // Dados próprios (não depende do que sobrou dos outros testes): 1 de cada situação.
    const id = await entrada(app, cat, 5);
    await reservar(app, id, 1, 'A2-ATIVA');
    await op(app, 'cancel_reservation', { reservationId: (await reservar(app, id, 1, 'A2-CANCELADA')).id });
    const Rc = await reservar(app, id, 1, 'A2-COM-SOBRA', { expected: true }), Rn = await reservar(app, id, 1, 'A2-SEM-SOBRA');
    await op(app, 'cut', { reservationId: Rc.id, confirmedBy: 'A2' }); await op(app, 'cut', { reservationId: Rn.id, confirmedBy: 'A2' });
    await op(app, 'receive_return', { returnId: Rc.id, quantity: 1, width: 100, height: 100, location: 'A-09', destination: 'store' });
    await op(app, 'no_return', { returnId: Rn.id, note: 'A2' });
    const cliA2 = (await estado()).clients.find(c => c.owner === 'client' && c.active);
    await op(app, 'ship', { itemId: await entrada(app, { ...cat, clientId: cliA2.id }, 1, { destination: 'return', location: 'B-02' }), delivery: 'A2' });
    igual((await auditar(dePg(admin))).violacoes, 0, 'auditoria limpa antes das adulterações');
    const sqlDe = Object.fromEntries(VERIFICACOES.map(([id, , sql]) => [id, sql]));
    const um = async (sql) => { const r = (await admin.query(sql)).rows[0]; ok(r, 'há linha para adulterar: ' + sql); return r; };
    const casos = [
      ['reservado_x_reservas', `SELECT id FROM items WHERE status='stored' AND quantity > reserved LIMIT 1`, (x) => [`UPDATE items SET reserved=reserved+1 WHERE id=$1`, [x.id]], (x) => x.id],
      ['reserva_em_item_indisponivel', `SELECT id, item_id FROM reservations WHERE status='reserved' LIMIT 1`, (x) => [`UPDATE items SET destination='return' WHERE id=$1`, [x.item_id]], (x) => x.id],
      ['reserva_cortada', `SELECT id FROM reservations WHERE status='cut' LIMIT 1`, (x) => [`DELETE FROM events WHERE operation_id='cut:'||$1`, [x.id]], (x) => x.id],
      ['reserva_cancelada', `SELECT id FROM reservations WHERE status='cancelled' LIMIT 1`, (x) => [`DELETE FROM events WHERE operation_id='cancel:'||$1`, [x.id]], (x) => x.id],
      ['reserva_ativa_com_desfecho', `SELECT id FROM reservations WHERE status='reserved' LIMIT 1`, (x) => [`UPDATE reservations SET cut_at='2026-01-01T00:00:00.000Z' WHERE id=$1`, [x.id]], (x) => x.id],
      ['reserva_sem_plano', `SELECT id FROM reservations WHERE status='reserved' LIMIT 1`, (x) => [`UPDATE reservations SET plan='  ' WHERE id=$1`, [x.id]], (x) => x.id],
      ['devolucao_x_retalho', `SELECT id FROM returns WHERE status='received' LIMIT 1`, (x) => [`UPDATE items SET return_id=NULL WHERE return_id=$1`, [x.id]], (x) => x.id],
      ['devolucao_conferida_sem_evento', `SELECT id FROM returns WHERE status='none' LIMIT 1`, (x) => [`DELETE FROM events WHERE operation_id='return:'||$1`, [x.id]], (x) => x.id],
      ['retalho_rastreio', `SELECT id FROM items WHERE parent_id IS NOT NULL LIMIT 1`, (x) => [`UPDATE items SET thickness=thickness+1 WHERE id=$1`, [x.id]], (x) => x.id],
      ['retalho_area', `SELECT id FROM items WHERE return_id IS NOT NULL LIMIT 1`, (x) => [`UPDATE items SET area=area*1000 WHERE id=$1`, [x.id]], (x) => x.id],
      ['conciliacao_entrada', `SELECT id, lot_id FROM items WHERE parent_id IS NULL LIMIT 1`, (x) => [`UPDATE lots SET initial_qty=initial_qty+1 WHERE id=$1`, [x.lot_id]], (x) => x.id],
      ['devolvido_fisicamente', `SELECT id FROM items WHERE status='returned' LIMIT 1`, (x) => [`DELETE FROM events WHERE operation_id='ship:'||$1`, [x.id]], (x) => x.id],
      ['evento_ship_sem_devolucao', null, () => [`INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES('EV-A2-SHIP','ship:FANTASMA','FANTASMA','ship','A2','A2','2026-10-25')`, []], () => 'ship:FANTASMA'],
      ['evento_item_inexistente', null, () => [`INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES('EV-A2-ITEM','a2-fantasma','FANTASMA','reserve','A2','A2','2026-10-25')`, []], () => 'EV-A2-ITEM'],
    ];
    const cobertas = [];
    for (const [id, sel, adulterar, esperado] of casos) {
      const x = sel ? await um(sel) : {};
      await admin.query('BEGIN');
      try {
        const [sql, params] = adulterar(x);
        // O histórico é só de inclusão (migração 0002): para provar que a auditoria detecta um evento apagado,
        // o dono desliga o gatilho DENTRO desta transação (desfeito no ROLLBACK).
        if (/^DELETE FROM events/.test(sql)) await admin.query('ALTER TABLE events DISABLE TRIGGER events_somente_inclusao');
        await admin.query(sql, params);
        const marcadas = (await admin.query(sqlDe[id])).rows.map(r => Object.values(r)[0]);
        ok(marcadas.includes(esperado(x)), `${id}: apontou a linha adulterada`, { esperado: esperado(x), marcadas: marcadas.slice(0, 5) });
        cobertas.push(id);
      } finally { await admin.query('ROLLBACK'); }
    }
    // Regras que o próprio esquema impede de violar: a adulteração precisa ser recusada pelo banco.
    for (const [id, sql] of [['quantidades', `UPDATE items SET reserved=quantity+1 WHERE id=(SELECT id FROM items LIMIT 1)`],
      ['operation_id_repetido', `INSERT INTO events(id,operation_id,item_id,type,description,actor,created) SELECT 'EV-A2-DUP', operation_id, '', 'x', 'x', 'x', '2026-10-25' FROM events LIMIT 1`],
      ['catalogo_active_valido', `UPDATE catalog_clients SET active=2 WHERE id=(SELECT id FROM catalog_clients LIMIT 1)`]]) {
      await admin.query('BEGIN');
      try { const e = await admin.query(sql).then(() => null, e => e); ok(e && /^23/.test(e.code), `${id}: o esquema recusou a adulteração`, e?.message ?? 'ACEITA'); cobertas.push(id); }
      finally { await admin.query('ROLLBACK'); }
    }
    igual([...cobertas].sort(), VERIFICACOES.map(v => v[0]).sort(), 'todas as regras da auditoria foram exercitadas');
    igual((await auditar(dePg(admin))).violacoes, 0, 'depois dos ROLLBACKs, auditoria limpa de novo');
  });
} finally {
  await pool.end().catch(() => {});
  if (!manter) { await admin.query(`DROP SCHEMA ${schema} CASCADE`); console.log('schema de teste removido:', schema); }
  await admin.end();
}
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
relatorio.testes = res.map(r => ({ nome: r.nome, ok: !r.falha, verificacoes: r.verificacoes, ms: r.ms, falha: r.falha?.split('\n')[0] }));
writeFileSync(path.join(SAIDA, 'relatorio-pg-real-extra.json'), JSON.stringify(relatorio, null, 2));
console.log(`\nPG real extra: ${res.length - f.length}/${res.length} testes aprovados. Relatório: ${path.join(SAIDA, 'relatorio-pg-real-extra.json')}`);
console.log('linha de base intacta:', sha256(LINHA_BASE) === '2862013A77D08ECBAB42A7DEDD26DC532ED88D63120D672C51AE75894C0D8010');
process.exitCode = f.length ? 1 : 0;
