// SOMENTE TESTE LOCAL: sobe um PostgreSQL descartável (PGlite em memória) em 127.0.0.1:<porta>, com o esquema
// aplicado e os dados de uma CÓPIA migrados e conferidos. Ao encerrar o processo, tudo é descartado.
// Uso: node --import ./testes/resolver-ts.mjs testes/servidor-pglite.mjs <porta> <origem.sqlite>
// O app conecta com DATABASE_URL=postgresql://postgres@127.0.0.1:<porta>/postgres e ESTOQUE_CHAPAS_PG_POOL_MAX=1
// (PGlite tem uma sessão só; com 1 conexão as transações nunca se misturam).
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { aplicarMigracoes } from '../scripts/pg/migracoes.mjs';
import { migrar } from '../scripts/pg/migrar-dados.mjs';
import { copiaDescartavel, novoPglite } from './apoio.mjs';

// Com origem "--vazio", sobe sem esquema nem dados (para testar os scripts de migração pela linha de comando).
const porta = Number(process.argv[2] || 5433), origem = process.argv[3];
if (!origem) throw Error('informe a origem (será copiada) ou --vazio');
const pg = await novoPglite();
let r = { origem_resumo: { contagens: 'banco vazio' } };
if (origem !== '--vazio') {
  await aplicarMigracoes(pg.q);
  const c = copiaDescartavel(origem, 'origem-servidor-pglite.sqlite');
  r = await migrar(pg.q, c.caminho, { permitirAvisos: true });
  if (!r.resultado.startsWith('APROVADA')) { console.error(r); process.exit(1); }
}
const server = new PGLiteSocketServer({ db: pg.db, port: porta, host: '127.0.0.1', maxConnections: 1 });
let conexoes = 0;
server.addEventListener?.('connection', () => console.log(`[pglite] conexão #${++conexoes} aberta`));
server.addEventListener?.('error', (e) => console.log('[pglite] erro do servidor:', e?.detail?.message ?? e));
await server.start();
console.log(`PGLITE PRONTO em 127.0.0.1:${porta} — ${JSON.stringify(r.origem_resumo.contagens)}`);
const parar = async () => { await server.stop(); await pg.fechar(); process.exit(0); };
process.on('SIGINT', parar); process.on('SIGTERM', parar);
