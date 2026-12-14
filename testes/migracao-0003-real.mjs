// Etapa 1 — ensaio da migração 0003 num PostgreSQL REAL de testes já existente (ex.: estoque_chapas_e2e_teste),
// com o mesmo modelo de papéis da produção (dono aplica a migração; o app só lê/insere).
// Travas: ESTOQUE_CHAPAS_PG_TESTE=confirmo; banco terminado em _teste (estoque_chapas é recusado); DATABASE_URL = DONO do
// banco; DATABASE_URL_APP = papel do app no MESMO banco. Nada das tabelas existentes é alterado (conferido por
// impressão digital linha a linha); as gravações de teste em item_changes são desfeitas (ROLLBACK).
// Uso: node --import ./testes/resolver-ts.mjs testes/migracao-0003-real.mjs
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createPgDatabase, executorFor } from '../lib/db/postgres.ts';
import { readCellHistory, readItemHistory } from '../app/api/inventory/history.ts';
import { dePg, destinoSeguro } from '../scripts/pg/conexao.mjs';
import { aplicarMigracoes } from '../scripts/pg/migracoes.mjs';
import { auditar } from '../scripts/pg/auditoria-integridade.mjs';
import { SAIDA, igual, ok, resultadosDosTestes, teste } from './apoio.mjs';

if (process.env.ESTOQUE_CHAPAS_PG_TESTE !== 'confirmo') throw Error('Defina ESTOQUE_CHAPAS_PG_TESTE=confirmo.');
if (!process.env.DATABASE_URL || !process.env.DATABASE_URL_APP) throw Error('Defina DATABASE_URL (dono) e DATABASE_URL_APP (app).');
const nomeBanco = (u) => decodeURIComponent(new URL(u).pathname.slice(1));
for (const u of [process.env.DATABASE_URL, process.env.DATABASE_URL_APP])
  if (!/_teste$/.test(nomeBanco(u)) || nomeBanco(u) === 'estoque_chapas') throw Error(`Recusado: "${nomeBanco(u)}" não é um banco de testes.`);
if (nomeBanco(process.env.DATABASE_URL) !== nomeBanco(process.env.DATABASE_URL_APP)) throw Error('Recusado: dono e app em bancos diferentes.');
mkdirSync(SAIDA, { recursive: true });

const dono = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: 'estoque-chapas-etapa1-dono' });
const app = new pg.Client({ connectionString: process.env.DATABASE_URL_APP, application_name: 'estoque-chapas-etapa1-app' });
await dono.connect(); await app.connect();
const info = (await dono.query(`SELECT current_database() banco, current_user usuario, pg_get_userbyid(d.datdba) dono, version() v
  FROM pg_database d WHERE d.datname = current_database()`)).rows[0];
const infoApp = (await app.query('SELECT current_database() banco, current_user usuario')).rows[0];
console.log('destino:', destinoSeguro(), '|', info.v.split(',')[0], '| dono:', info.dono, '| app:', infoApp.usuario);
if (info.banco !== infoApp.banco || info.usuario !== info.dono || infoApp.usuario === info.dono) { await dono.end(); await app.end(); throw Error('Recusado: papéis inesperados.'); }
const q = dePg(dono);
const relatorio = { banco: info.banco, dono: info.usuario, app: infoApp.usuario, versao: info.v };

const TABELAS = ['lots', 'items', 'reservations', 'returns', 'events', 'catalog_clients', 'catalog_materials', 'catalog_alloys', 'catalog_thicknesses'];
async function digital() {   // uma consulta por vez na mesma conexão
  const r = {};
  for (const t of TABELAS) r[t] = (await dono.query(`SELECT count(*)::int n, md5(COALESCE(string_agg(x::text, '|' ORDER BY x.id), '')) h FROM ${t} x`)).rows[0];
  return r;
}
const migracoes = async () => (await dono.query('SELECT version, file, sha256 FROM schema_migrations ORDER BY version')).rows;

try {
  let antes;
  await teste('Real: migração 0003 aplicada pelo dono, uma única vez, sem alterar nenhuma linha existente', async () => {
    antes = await digital(); relatorio.antes = antes; relatorio.migracoes_antes = await migracoes();
    const aplicadas = await aplicarMigracoes(q, (m) => console.log('       ' + m));
    relatorio.aplicadas = aplicadas;
    ok(aplicadas.length === 0 || JSON.stringify(aplicadas) === JSON.stringify(['0003_auditoria_edicoes.sql']), 'só a 0003 (ou nada, se já aplicada)', aplicadas);
    igual(await aplicarMigracoes(q, () => {}), [], 'segunda execução não aplica nada');
    igual(await digital(), antes, 'as 9 tabelas existentes idênticas (contagem e impressão digital md5)');
    igual((await migracoes()).map(m => m.version), ['0001', '0002', '0003'], 'schema_migrations: 0001, 0002, 0003');
    relatorio.migracoes_depois = await migracoes();
  });

  await teste('Real: estrutura, dono e gatilhos da item_changes', async () => {
    const t = (await dono.query("SELECT tableowner FROM pg_tables WHERE schemaname='public' AND tablename='item_changes'")).rows[0];
    igual(t?.tableowner, info.dono, 'tabela criada pelo dono');
    const g = (await dono.query("SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid='item_changes'::regclass AND NOT tgisinternal ORDER BY 1")).rows;
    igual(g.map(x => [x.tgname, x.tgenabled]), [['item_changes_sem_truncate', 'O'], ['item_changes_somente_inclusao', 'O']], 'gatilhos ativos');
    // Vazia só logo depois de aplicada; depois disso, o banco de testes recebe as edições das outras suítes.
    const n = (await dono.query('SELECT count(*)::int n FROM item_changes')).rows[0].n;
    ok(relatorio.aplicadas.length ? n === 0 : n >= 0, relatorio.aplicadas.length ? 'nasce vazia' : `já existia (${n} registro(s) de outras suítes)`, n);
  });

  await teste('Real: privilégios do app na item_changes seguem o modelo (SELECT/INSERT/UPDATE; sem DELETE/TRUNCATE)', async () => {
    const p = (await app.query(`SELECT has_table_privilege(current_user,'item_changes','SELECT') s, has_table_privilege(current_user,'item_changes','INSERT') i,
      has_table_privilege(current_user,'item_changes','UPDATE') u, has_table_privilege(current_user,'item_changes','DELETE') d,
      has_table_privilege(current_user,'item_changes','TRUNCATE') t`)).rows[0];
    igual(p, { s: true, i: true, u: true, d: false, t: false }, 'privilégios herdados do padrão do dono');
  });

  await teste('Real: papel do app grava e não consegue alterar nem apagar o histórico de edições (tudo desfeito)', async () => {
    const it = (await app.query('SELECT id, lot_id FROM items ORDER BY id LIMIT 1')).rows[0];
    const n0 = (await dono.query('SELECT count(*)::int n FROM item_changes')).rows[0].n;
    ok(it, 'há item no banco de testes');
    const insere = `INSERT INTO item_changes(id,operation_id,item_id,lot_id,field,scope,old_value,new_value,kind,affects_label,reason,actor,created)
      VALUES('ETAPA1-REAL','etapa1-real-'||gen_random_uuid(),$1,$2,'location','item','A-01','A-02','edicao',1,NULL,'teste-etapa1','2026-10-28T00:00:00Z')`;
    for (const [sql, nome] of [["UPDATE item_changes SET actor='outra pessoa' WHERE id='ETAPA1-REAL'", 'UPDATE'], ["DELETE FROM item_changes WHERE id='ETAPA1-REAL'", 'DELETE'], ['TRUNCATE item_changes', 'TRUNCATE'],
      ['ALTER TABLE item_changes DISABLE TRIGGER item_changes_somente_inclusao', 'DESLIGAR GATILHO']]) {
      await app.query('BEGIN');
      let e = null;
      try { igual((await app.query(insere, [it.id, it.lot_id])).rowCount, 1, 'INSERT permitido'); await app.query(sql); } catch (x) { e = x; } finally { await app.query('ROLLBACK'); }
      ok(e && (e.code === '42501' || /must be owner/i.test(e.message)), nome + ' recusado', e?.message ?? 'PERMITIDO');
    }
    igual((await dono.query('SELECT count(*)::int n FROM item_changes')).rows[0].n, n0, 'nada ficou gravado');
  });

  await teste('Real: consultas de histórico por célula e da chapa no PostgreSQL real (papel do app)', async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL_APP, max: 2 });
    try {
      const d = createPgDatabase(executorFor(() => pool));
      // Uma chapa sem edições registradas (o banco de testes acumula as edições das outras suítes).
      const it = (await app.query('SELECT id FROM items i WHERE NOT EXISTS (SELECT 1 FROM item_changes c WHERE c.item_id=i.id OR c.lot_id=i.lot_id) ORDER BY id LIMIT 1')).rows[0];
      const c = await readCellHistory(d, it.id, 'nf');
      igual([c.itemId, c.changes.length], [it.id, 0], 'célula sem edições: lista vazia (nada é inventado)');
      const h = await readItemHistory(d, it.id);
      const ev = (await app.query('SELECT count(*)::int n FROM events WHERE item_id=$1', [it.id])).rows[0].n;
      igual([h.changes.length, h.events.length], [0, ev], 'histórico da chapa: só as movimentações que existem');
      const plano = (await app.query("EXPLAIN SELECT * FROM item_changes WHERE item_id='x' AND field IN ('location')")).rows.map(r => r['QUERY PLAN']).join(' ');
      relatorio.plano_consulta_celula = plano;
    } finally { await pool.end(); }
  });

  await teste('Real: auditoria de integridade sem violações (inclui as verificações da 0003)', async () => {
    const a = await auditar(q);
    relatorio.auditoria = { violacoes: a.violacoes, verificacoes: a.verificacoes.map(v => [v.id, v.violacoes]), contagens: a.contagens };
    igual(a.violacoes, 0, 'sem violações');
    ok(a.verificacoes.some(v => v.id === 'edicao_lote_coerente'), 'verificações de edições incluídas');
    igual(await digital(), antes, 'tabelas existentes ainda idênticas ao final');
  });
} finally { await dono.end(); await app.end(); }

const res = resultadosDosTestes(), f = res.filter(r => r.falha);
relatorio.testes = res;
writeFileSync(path.join(SAIDA, 'relatorio-migracao-0003-real.json'), JSON.stringify(relatorio, null, 2));
console.log(`\nMigração 0003 em PostgreSQL real (${info.banco}): ${res.length - f.length}/${res.length} testes aprovados. Relatório: ${path.join(SAIDA, 'relatorio-migracao-0003-real.json')}`);
process.exitCode = f.length ? 1 : 0;
