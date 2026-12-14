// Testes dos scripts scripts\pg\backup.ps1 e scripts\pg\restaurar-teste.ps1 no PostgreSQL de DESENVOLVIMENTO
// (.pg-dev, porta 55432). Faz backup do banco estoque_chapas (cópia dos dados da demo), grava os arquivos só em
// testes\saida\backup-*, restaura apenas em bancos estoque_chapas_*restore_teste (recriados e apagados) e confere
// que o estoque_chapas não mudou. Senhas lidas de .pg-dev\segredos e passadas por variável de ambiente (nunca impressas).
// Uso: node --import ./testes/resolver-ts.mjs testes/backup-restauracao.mjs
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import {RAIZ, SAIDA, PGDEV, PG_BIN, PG_PORTA, ok, igual, teste, resultadosDosTestes} from './apoio.mjs';

// .pg-dev por padrão, ou o cluster isolado de ESTOQUE_CHAPAS_TESTE_PGDEV / ESTOQUE_CHAPAS_TESTE_PG_PORTA (testes\apoio.mjs).
const BIN = PG_BIN, PORTA = PG_PORTA;
const senhas = JSON.parse(readFileSync(path.join(PGDEV, 'segredos', 'senhas.json'), 'utf8'));
const DESTINO = path.join(SAIDA, 'backup-' + Date.now());
mkdirSync(DESTINO, {recursive: true});
const ps = (script, args, senha) => {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'pg', script), ...args],
    {encoding: 'utf8', env: {...process.env, PGPASSWORD: senha, DATABASE_URL: ''}, timeout: 300_000});
  return {codigo: r.status, saida: (r.stdout ?? '') + (r.stderr ?? '')};
};
const backup = (extra = []) => ps('backup.ps1', ['-Destino', DESTINO, '-PgBin', BIN, '-Porta', String(PORTA), ...extra], senhas.estoque_chapas_owner);
const restaurar = (arquivo, extra = []) => ps('restaurar-teste.ps1', ['-Arquivo', arquivo, '-PgBin', BIN, '-Porta', String(PORTA), '-App', RAIZ, ...extra], senhas.postgres);
const admin = new pg.Pool({host: '127.0.0.1', port: PORTA, user: 'postgres', password: senhas.postgres, database: 'postgres', max: 1});
const bancos = async () => (await admin.query("SELECT datname FROM pg_database WHERE datname LIKE 'estoque_chapas%' ORDER BY 1")).rows.map(r => r.datname);
const fonte = new pg.Pool({host: '127.0.0.1', port: PORTA, user: 'postgres', password: senhas.postgres, database: 'estoque_chapas', max: 1});
const resumo = async (p) => (await p.query(`SELECT (SELECT count(*) FROM lots)::int lots, (SELECT count(*) FROM items)::int items, (SELECT count(*) FROM reservations)::int reservations,
  (SELECT count(*) FROM returns)::int returns, (SELECT count(*) FROM events)::int events, (SELECT md5(string_agg(id||operation_id||actor||created, ',' ORDER BY id)) FROM events) eventos_md5,
  (SELECT md5(string_agg(id||quantity||reserved||location||status, ',' ORDER BY id)) FROM items) itens_md5`)).rows[0];
const dumps = () => readdirSync(DESTINO).filter(f => /\.dump$/.test(f)).sort();
const log = () => existsSync(path.join(DESTINO, 'backup.log')) ? readFileSync(path.join(DESTINO, 'backup.log'), 'utf8') : '';

const antes = await resumo(fonte), bancosAntes = await bancos();
let dump;
try {
  await teste('R1: backup gera arquivo conferido, SHA-256 e registro', async () => {
    const r = backup();
    igual(r.codigo, 0, 'saída 0');
    const ds = dumps(); igual(ds.length, 1, 'um .dump');
    dump = path.join(DESTINO, ds[0]);
    ok(/^estoque_chapas_\d{8}_\d{6}\.dump$/.test(ds[0]), 'nome com data e hora', ds[0]);
    ok(existsSync(dump + '.sha256') && readFileSync(dump + '.sha256', 'utf8').startsWith(spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-FileHash -Algorithm SHA256 '${dump}').Hash`], {encoding: 'utf8'}).stdout.trim()), 'SHA-256 gravado e correto');
    ok(/\tOK\testoque_chapas\t/.test(log()), 'linha OK no backup.log', log());
    ok(!readdirSync(DESTINO).some(f => f.endsWith('.parcial')), 'nenhum .parcial');
    ok(!/senha|password=/i.test(r.saida + log()), 'nenhuma senha na saída ou no registro');
  });

  await teste('R2: falha no backup (servidor errado) não deixa arquivo pela metade', async () => {
    const r = ps('backup.ps1', ['-Destino', DESTINO, '-PgBin', BIN, '-Porta', '1'], senhas.estoque_chapas_owner);
    igual(r.codigo, 1, 'saída 1');
    igual(dumps().length, 1, 'continua só o backup bom');
    ok(!readdirSync(DESTINO).some(f => f.endsWith('.parcial')), 'nenhum .parcial');
    ok(/\tFALHA\testoque_chapas\t/.test(log()), 'linha FALHA no registro');
  });

  await teste('R3: restauração de teste: SHA confere, auditoria sem violações, banco de teste apagado no fim', async () => {
    const r = restaurar(dump);
    igual(r.codigo, 0, 'saída 0' + (r.codigo ? ': ' + r.saida.slice(-600) : ''));
    ok(/SHA-256 confere/.test(r.saida) && /Nenhuma violação/.test(r.saida), 'SHA e auditoria', r.saida.slice(-600));
    ok(/lots=9 .*events=50/.test(r.saida) || /events=50/.test(r.saida), 'contagens iguais às da origem', r.saida.match(/linhas: .*/)?.[0]);
    ok(/gatilhos do histórico restaurados: 2/.test(r.saida), 'histórico continua só de inclusão no banco restaurado');
    ok(/RESTAURACAO-OK/.test(log()), 'linha RESTAURACAO-OK no registro');
    igual(await bancos(), bancosAntes, 'banco de teste removido (nenhum banco novo)');
  });

  await teste('R4: banco restaurado é idêntico à origem (paridade com a cópia SQLite dos dados da demo)', async () => {
    const r = restaurar(dump, ['-Manter', '-BancoTeste', 'estoque_chapas_paridade_restore_teste']);
    igual(r.codigo, 0, 'restaurado e mantido');
    const restaurado = new pg.Pool({host: '127.0.0.1', port: PORTA, user: 'postgres', password: senhas.postgres, database: 'estoque_chapas_paridade_restore_teste', max: 1});
    try { igual(await resumo(restaurado), antes, 'contagens e somas de verificação de eventos e itens iguais às do estoque_chapas'); } finally { await restaurado.end(); }
    const copia = readdirSync(path.join(RAIZ, 'testes', 'saida')).filter(d => d.startsWith('paridade-fase4-')).sort().pop();
    const p = spawnSync(process.execPath, ['--import', './testes/resolver-ts.mjs', 'testes/paridade-leitura.mjs', '--origem', path.join(RAIZ, 'testes', 'saida', copia, 'origem-paridade.sqlite')],
      {cwd: RAIZ, encoding: 'utf8', env: {...process.env, DATABASE_URL: `postgresql://postgres:${encodeURIComponent(senhas.postgres)}@127.0.0.1:${PORTA}/estoque_chapas_paridade_restore_teste`}});
    ok(p.status === 0 && /11\/11/.test(p.stdout), 'paridade 11/11 entre a cópia SQLite e o banco restaurado', (p.stdout + p.stderr).slice(-400));
    await admin.query('DROP DATABASE estoque_chapas_paridade_restore_teste WITH (FORCE)');
  });

  await teste('R5: backup adulterado ou truncado é recusado e nada fica restaurado', async () => {
    const adulterado = path.join(DESTINO, 'adulterado.dump'); copyFileSync(dump, adulterado);
    const b = readFileSync(adulterado); b[Math.floor(b.length / 2)] ^= 0xff; writeFileSync(adulterado, b);
    copyFileSync(dump + '.sha256', adulterado + '.sha256');
    const r1 = restaurar(adulterado);
    ok(r1.codigo === 1 && /SHA-256 diferente/.test(r1.saida), 'adulterado: recusado pelo SHA-256', r1.saida.slice(-300));
    const truncado = path.join(DESTINO, 'truncado.dump'); writeFileSync(truncado, readFileSync(dump).subarray(0, 2000));
    const r2 = restaurar(truncado);
    ok(r2.codigo === 1 && /RESTAURACAO-FALHA/.test(log()), 'truncado (sem .sha256): pg_restore falha e o teste reprova', r2.saida.slice(-300));
    igual(await bancos(), bancosAntes, 'nenhum banco de teste sobrou');
  });

  await teste('R6: o teste de restauração recusa nome de banco que não seja *_restore_teste', async () => {
    for (const nome of ['estoque_chapas', 'estoque_chapas_e2e_teste', 'postgres', 'estoque_chapas_restore_teste; DROP DATABASE estoque_chapas']) {
      const r = restaurar(dump, ['-BancoTeste', nome]);
      ok(r.codigo === 1 && /precisa se chamar/.test(r.saida), 'recusado: ' + nome, r.saida.slice(-200));
    }
    igual(await resumo(fonte), antes, 'estoque_chapas intacto');
  });

  await teste('R7: retenção só apaga backups antigos deste banco e mantém sempre os mais recentes', async () => {
    const velho = new Date('2026-01-01T00:00:00Z');
    for (let i = 1; i <= 20; i++) { const f = path.join(DESTINO, `estoque_chapas_2026010${i < 10 ? '1' : '2'}_0000${String(i).padStart(2, '0')}.dump`); writeFileSync(f, 'x'); utimesSync(f, velho, velho); }
    for (const outro of ['outro_banco_20200101_000000.dump', 'estoque_chapas_manual.dump']) { writeFileSync(path.join(DESTINO, outro), 'x'); utimesSync(path.join(DESTINO, outro), velho, velho); }
    await new Promise(r => setTimeout(r, 1100));
    const r = backup(['-RetencaoDias', '30', '-ManterNoMinimo', '14']);
    igual(r.codigo, 0, 'backup com retenção: saída 0');
    const ficaram = dumps().filter(f => /^estoque_chapas_\d{8}_\d{6}\.dump$/.test(f));
    igual(ficaram.length, 14, 'ficaram exatamente os 14 mais recentes do padrão');
    ok(ficaram.includes(path.basename(dump)) && ficaram.filter(f => f.startsWith('estoque_chapas_20261')).length === 2, 'os 2 backups reais (recentes) continuam', ficaram);
    ok(existsSync(path.join(DESTINO, 'outro_banco_20200101_000000.dump')) && existsSync(path.join(DESTINO, 'estoque_chapas_manual.dump')), 'arquivos fora do padrão não são tocados');
    igual((log().match(/\tRETENCAO\t/g) ?? []).length, 8, '8 apagados registrados (22 do padrão - 14)');
  });
} finally {
  igual(await resumo(fonte), antes, 'estoque_chapas não mudou durante os testes');
  await fonte.end(); await admin.end();
}
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nBackup e restauração: ${res.length - f.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações. Arquivos: ${DESTINO}`);
process.exitCode = f.length ? 1 : 0;
