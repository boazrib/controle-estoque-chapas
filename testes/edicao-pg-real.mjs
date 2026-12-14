// Etapa 2 — servidor da planilha num PostgreSQL REAL de testes, com várias sessões: a suíte completa de
// testes/edicao-servidor.mjs e corridas com bloqueio de linha de verdade (o que o PGlite, de uma sessão, não reproduz).
// Cria um SCHEMA novo e exclusivo (ec_edicao_<data>) e, no fim, apaga SÓ esse schema.
// Travas: ESTOQUE_CHAPAS_PG_TESTE=confirmo; banco terminado em _teste. Uso (DATABASE_URL do DONO do banco de testes):
//   node --import ./testes/resolver-ts.mjs testes/edicao-pg-real.mjs
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createPgDatabase, executorFor } from '../lib/db/postgres.ts';
import { readInventory } from '../app/api/inventory/service.ts';
import { dePg, destinoSeguro } from '../scripts/pg/conexao.mjs';
import { aplicarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { auditar } from '../scripts/pg/auditoria-integridade.mjs';
import { LINHA_BASE, SAIDA, copiaDescartavel, igual, ok, resultadosDosTestes, teste } from './apoio.mjs';
import { entrada, op, reservar } from './executar-testes.mjs';
import { suiteEdicao } from './edicao-servidor.mjs';

if (process.env.ESTOQUE_CHAPAS_PG_TESTE !== 'confirmo') throw Error('Defina ESTOQUE_CHAPAS_PG_TESTE=confirmo (este teste GRAVA no banco de testes).');
if (!process.env.DATABASE_URL) throw Error('Defina DATABASE_URL do banco de TESTES.');
const schema = 'ec_edicao_' + new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const conexao = { connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}`, application_name: 'estoque-chapas-teste-edicao' };
mkdirSync(SAIDA, { recursive: true });
console.log('destino:', destinoSeguro(), '| schema:', schema);
const admin = new pg.Client(conexao);
await admin.connect();
const info = (await admin.query('SELECT current_database() AS banco, current_user AS usuario')).rows[0];
if (!/_teste$/.test(info.banco) || info.banco === 'estoque_chapas') { await admin.end(); throw Error(`Recusado: o banco "${info.banco}" não é de testes.`); }
await admin.query(`CREATE SCHEMA ${schema}`);
const pool = new pg.Pool({ ...conexao, max: 12 });
pool.on('error', e => console.error('pool:', e.message));
const app = createPgDatabase(executorFor(() => pool));
const q = dePg(admin);
const raw = async (sql, args = []) => { let n = 0; return (await admin.query(sql.replace(/\?/g, () => '$' + ++n), args)).rows; };
const item = async (id) => (await readInventory(app)).items.find(i => i.id === id);
const espera = (ms) => new Promise(r => setTimeout(r, ms));
// Outra sessão com uma transação aberta segurando a linha da chapa (como um usuário no meio de uma reserva ou corte).
async function outraSessao(fn) { const c = await pool.connect(); await c.query('BEGIN'); await fn(c); return c; }

try {
  await teste('PG real: migrações e dados da linha de base no schema de teste', async () => {
    await aplicarMigracoes(q, () => {});
    const r = await migrar(q, copiaDescartavel(LINHA_BASE, 'base-edicao-pg-real.sqlite').caminho, { log: () => {} });
    ok(r.resultado.startsWith('APROVADA'), r.resultado, r.divergencias);
  });
  const { A } = await suiteEdicao('PG real', app, raw, { pg: true, q });
  const s = await readInventory(app), cat = { materialId: s.materials.find(m => m.name === 'Material Etapa2 A').id,
    alloyId: s.alloys.find(a => a.name === 'Liga E2-A1').id, thicknessId: s.thicknesses.find(t => Number(t.value) === 7.123).id,
    clientId: s.clients.find(c => c.name === 'Dono Etapa2').id };
  const esp2 = s.thicknesses.find(t => Number(t.value) === 8.456).id;

  await teste('PG real: reserva aberta em outra sessão — a edição da espessura espera e é recusada no COMMIT dela', async () => {
    const Z = await entrada(app, cat, 3), z0 = await item(Z);
    const c = await outraSessao(async (c) => {
      await c.query("UPDATE items SET reserved=reserved+1 WHERE id=$1", [Z]);
      await c.query("INSERT INTO reservations(id,item_id,plan,production_orders,quantity,expected,destination,status,created) VALUES($1,$2,'CORRIDA-REAL','',1,0,'store','reserved',$3)", ['RES-' + Z, Z, new Date().toISOString()]);
    });
    const t0 = Date.now();
    const pend = op(app, 'edit_item', { changes: [{ itemId: Z, field: 'thickness', expected: z0.thickness, value: esp2 }] }).then(() => null, e => e);
    await espera(400); await c.query('COMMIT'); c.release();
    const e = await pend;
    ok(Date.now() - t0 >= 400, 'a edição esperou o bloqueio da linha');
    ok(e && /registro mudou|alterado/i.test(e.message), 'edição recusada depois que a reserva entrou', e?.message ?? 'GRAVOU');
    const z = await item(Z);
    igual([Number(z.thickness), z.reserved], [Number(z0.thickness), 1], 'espessura intacta, reserva registrada');
  });

  await teste('PG real: demonstração do risco evitado — só a subconsulta de reservas deixaria a edição passar', async () => {
    const Z = await entrada(app, cat, 3);
    const c = await outraSessao(async (c) => {
      await c.query("UPDATE items SET reserved=reserved+1 WHERE id=$1", [Z]);
      await c.query("INSERT INTO reservations(id,item_id,plan,production_orders,quantity,expected,destination,status,created) VALUES($1,$2,'DEMO','',1,0,'store','reserved',$3)", ['RES-' + Z, Z, new Date().toISOString()]);
    });
    const d = await pool.connect();
    try {
      await d.query('BEGIN');
      const pend = d.query("UPDATE items SET thickness=99 WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.item_id=items.id AND r.status='reserved')", [Z]);
      await espera(300); await c.query('COMMIT'); c.release();
      const r = await pend;
      igual(r.rowCount, 1, 'sem reserved=0 na linha, o UPDATE passaria (por isso a trava está na própria linha)');
      await d.query('ROLLBACK');
    } finally { d.release(); }
    igual(Number((await item(Z)).thickness), 7.123, 'demonstração desfeita (ROLLBACK)');
  });

  await teste('PG real: corte em outra sessão durante a correção administrativa — correção recusada, nada pela metade', async () => {
    const Z = await entrada(app, cat, 4), R = await reservar(app, Z, 1, 'CORR-CORTE');
    const z0 = await item(Z);
    const c = await outraSessao(async (c) => { await c.query("UPDATE items SET quantity=quantity-1, reserved=reserved-1 WHERE id=$1", [Z]); });
    const pend = op(app, 'admin_correction', { itemId: Z, changes: [{ field: 'thickness', expected: z0.thickness, value: esp2 }], reason: 'Certificado do fornecedor corrigido', confirmAffected: [Z] }).then(() => null, e => e);
    await espera(400); await c.query('COMMIT'); c.release();
    const e = await pend;
    ok(e && /registro mudou|alterado/i.test(e.message), 'correção recusada (o corte mudou a chapa depois da leitura)', e?.message ?? 'GRAVOU');
    igual(Number((await item(Z)).thickness), Number(z0.thickness), 'espessura intacta');
    igual((await raw('SELECT count(*)::int n FROM item_changes WHERE item_id=?', [Z]))[0].n, 0, 'nenhuma auditoria gravada');
    // A "outra sessão" simulou só a baixa do corte (sem reserva cortada nem movimentação): desfeita para a auditoria final.
    await raw('UPDATE items SET quantity=quantity+1, reserved=reserved+1 WHERE id=?', [Z]);
    void R;
  });

  await teste('PG real: 10 sessões editam a mesma célula ao mesmo tempo — exatamente uma grava', async () => {
    const Z = await entrada(app, cat, 2);
    const r = await Promise.allSettled(Array.from({ length: 10 }, (_, k) => op(app, 'edit_item', { changes: [{ itemId: Z, field: 'location', expected: 'A-07', value: `B-${String(k + 1).padStart(2, '0')}` }] })));
    igual(r.filter(x => x.status === 'fulfilled').length, 1, '1 aceita, 9 recusadas');
    const gravado = (await item(Z)).location;
    const aud = await raw("SELECT new_value FROM item_changes WHERE item_id=? AND field='location'", [Z]);
    igual(aud.map(a => a.new_value), [gravado], 'auditoria igual ao valor gravado');
  });

  await teste('PG real: auditoria de integridade sem violações ao final (exceto as adulterações provocadas pela suíte)', async () => {
    const v = (await auditar(q)).verificacoes.filter(x => x.violacoes).map(x => [x.id, x.violacoes]);
    igual(v, [['conciliacao_entrada', 1]], 'só a adulteração deliberada do teste de auditoria (ajuste falso) aparece');
  });
  void A;
} finally {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  console.log('schema de teste removido:', schema);
  await admin.end();
}
const res = resultadosDosTestes(), f = res.filter(r => r.falha), total = res.reduce((a, r) => a + r.verificacoes, 0);
writeFileSync(path.join(SAIDA, 'relatorio-edicao-pg-real.json'), JSON.stringify({ schema, testes: res }, null, 2));
console.log(`\nServidor da planilha em PostgreSQL real: ${res.length - f.length}/${res.length} testes aprovados, ${total} verificações.`);
process.exitCode = f.length ? 1 : 0;
