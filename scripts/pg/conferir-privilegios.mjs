// Estoque de Chapas — conferência SÓ DE LEITURA dos privilégios do papel do APLICATIVO (modelo de
// db/postgres/criar-banco-e-usuarios.sql e da migração 0002), pelo catálogo do PostgreSQL: nenhuma gravação é tentada.
// Pode rodar no banco REAL (homologação ou produção). Uma única transação READ ONLY.
// Substitui, no servidor, o teste de desenvolvimento test:pg-privilegios (que tenta as operações e desfaz com ROLLBACK
// e só roda em bancos *_teste com um papel que o servidor não tem).
// Confere: o usuário conectado não é dono, membro do dono nem superusuário; em TODAS as tabelas do esquema public:
// SELECT/INSERT/UPDATE sim, DELETE/TRUNCATE/TRIGGER/REFERENCES não, e o app não é dono; esquema public sem CREATE;
// banco sem CREATE e sem TEMP; gatilhos do histórico só de inclusão presentes e ativos em events.
// Uso (DATABASE_URL com o papel do APP, ex.: estoque_chapas_app; a senha nunca é impressa):
//   node scripts\pg\conferir-privilegios.mjs            Códigos: 0 = conforme; 1 = divergência; 2 = recusado/erro.
import {abrirPg, destinoSeguro} from './conexao.mjs';

const TABELAS = ['catalog_clients', 'catalog_materials', 'catalog_alloys', 'catalog_thicknesses', 'lots', 'items', 'reservations', 'returns', 'events'];
const PERMITIDOS = ['SELECT', 'INSERT', 'UPDATE'], PROIBIDOS = ['DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES'];
const GATILHOS = ['events_somente_inclusao', 'events_sem_truncate'];
const GATILHOS_EDICOES = ['item_changes_somente_inclusao', 'item_changes_sem_truncate'];

let falhas = 0, verif = 0;
const conf = (cond, msg, det = '') => { verif++; if (cond) console.log('ok     ' + msg); else { falhas++; console.log('FALHOU ' + msg + (det ? ` (${det})` : '')); } };

let c;
try {
  c = await abrirPg();
  console.log(`Destino: ${destinoSeguro()}`);
  await c.q.transaction(async t => {
    await t.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const i = (await t.query(`SELECT current_user u, current_database() b, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls,
        pg_get_userbyid(d.datdba) dono, pg_has_role(current_user, d.datdba, 'MEMBER') membro_dono
      FROM pg_roles r, pg_database d WHERE r.rolname = current_user AND d.datname = current_database()`)).rows[0];
    console.log(`Usuário conectado: ${i.u} | banco: ${i.b} | dono do banco: ${i.dono}`);
    if (i.rolsuper || i.u === i.dono || i.membro_dono) {
      console.log('RECUSADO: conecte com o papel do APLICATIVO (não com o dono do banco, um membro dele ou um superusuário).');
      process.exitCode = 2; return;
    }
    conf(!i.rolcreaterole && !i.rolcreatedb && !i.rolbypassrls, 'o papel do app não cria papéis nem bancos e não ignora regras de segurança de linha');
    const existentes = (await t.query(`SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows;
    for (const n of TABELAS) conf(existentes.some(e => e.tablename === n), `tabela ${n} existe (migrações aplicadas)`);
    for (const {tablename: n, tableowner: dono} of existentes) {
      const q = async p => (await t.query('SELECT has_table_privilege(current_user, $1, $2) v', [`public.${n}`, p])).rows[0].v;
      const sim = [], nao = [];
      for (const p of PERMITIDOS) if (!(await q(p))) nao.push(p);
      for (const p of PROIBIDOS) if (await q(p)) sim.push(p);
      conf(nao.length === 0 && sim.length === 0 && dono !== i.u, `${n}: só SELECT, INSERT e UPDATE; dono ${dono}`,
        [nao.length ? 'falta ' + nao.join('/') : '', sim.length ? 'tem ' + sim.join('/') : '', dono === i.u ? 'o app é dono' : ''].filter(Boolean).join('; '));
    }
    const sch = (await t.query(`SELECT has_schema_privilege(current_user, 'public', 'USAGE') uso, has_schema_privilege(current_user, 'public', 'CREATE') cria`)).rows[0];
    conf(sch.uso && !sch.cria, 'esquema public: USAGE sim, CREATE não');
    const db = (await t.query(`SELECT has_database_privilege(current_user, current_database(), 'CONNECT') con,
        has_database_privilege(current_user, current_database(), 'CREATE') cria, has_database_privilege(current_user, current_database(), 'TEMP') temp`)).rows[0];
    conf(db.con && !db.cria && !db.temp, 'banco: CONNECT sim, CREATE e TEMP não', `CREATE=${db.cria} TEMP=${db.temp}`);
    const g = (await t.query(`SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = 'public.events'::regclass AND NOT tgisinternal`)).rows;
    for (const n of GATILHOS) { const x = g.find(y => y.tgname === n); conf(x && x.tgenabled !== 'D', `gatilho ${n} (histórico só de inclusão) presente e ativo`, x ? `estado ${x.tgenabled}` : 'ausente'); }
    // Histórico de edições (migração 0003): quando a tabela existe, os gatilhos dela também são exigidos.
    if (existentes.some(e => e.tablename === 'item_changes')) {
      const g2 = (await t.query(`SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = 'public.item_changes'::regclass AND NOT tgisinternal`)).rows;
      for (const n of GATILHOS_EDICOES) { const x = g2.find(y => y.tgname === n); conf(x && x.tgenabled !== 'D', `gatilho ${n} (histórico de edições só de inclusão) presente e ativo`, x ? `estado ${x.tgenabled}` : 'ausente'); }
    }
  });
  if (process.exitCode !== 2) {
    console.log(`\nPrivilégios do papel do app: ${verif - falhas}/${verif} conformes. Nada foi alterado (transação somente leitura).`);
    process.exitCode = falhas ? 1 : 0;
  }
} catch (e) {
  console.log('ERRO: ' + (e?.message ?? e) + ' (nada foi alterado)'); process.exitCode = 2;
} finally { try { await c?.fechar(); } catch {} }
