// Prepara exclusivamente o banco D1 LOCAL para a versão de testes.
// Funciona em Windows (PowerShell/CMD) e Linux; nunca usa --remote.
import {existsSync, cpSync, mkdirSync, readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = path.join(root, 'dist', 'server', 'wrangler.json');
const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const state = path.join(root, '.wrangler', 'state');

function runNode(args, capture = false) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
    env: process.env,
  });
  if (result.error) throw result.error;
  return result;
}
function wranglerArgs(sqlOrFile, isFile = false) {
  return ['--import', './scripts/sites-env.mjs', wrangler,
    'd1', 'execute', 'DB', '--local', '--config', config,
    '--persist-to', state, isFile ? '--file' : '--command', sqlOrFile];
}
function query(sql) {return runNode(wranglerArgs(sql), true);}
function exists(sql) {return query(sql).status === 0;}
function apply(filename) {
  console.log(`\nAplicando migração LOCAL: ${filename}`);
  const result = runNode(wranglerArgs(path.join(root, 'drizzle', filename), true));
  if (result.status !== 0) throw new Error(`Falha em ${filename}. Interrompido para preservar os dados.`);
}

try {
  if (!existsSync(wrangler)) throw new Error('Dependências não instaladas. Execute npm.cmd ci primeiro.');
  if (!existsSync(config)) {
    console.log('Gerando a configuração local do Wrangler (build)...');
    const build = runNode(['scripts/run-framework.mjs', 'build']);
    if (build.status !== 0 || !existsSync(config)) throw new Error('Build não gerou dist/server/wrangler.json.');
  }
  const probe = query('SELECT name FROM sqlite_master LIMIT 1;');
  if (probe.status !== 0) {
    process.stderr.write(probe.stderr || probe.stdout || '');
    throw new Error('Não foi possível abrir o banco D1 local. Nenhuma migração foi aplicada.');
  }
  if (existsSync(state) && readdirSync(state).length) {
    const name = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(root, 'backups', `d1-local-${name}`);
    mkdirSync(path.dirname(backup), {recursive: true});
    cpSync(state, backup, {recursive: true});
    console.log(`Cópia do banco local: ${backup}`);
  }
  const lots = exists('SELECT id FROM lots LIMIT 0;');
  const items = exists('SELECT id FROM items LIMIT 0;');
  if (lots !== items) throw new Error('Estrutura inicial incompleta. Não aplicarei a migração automaticamente.');
  if (!lots) apply('0000_nifty_reavers.sql');

  const clients = exists('SELECT id FROM catalog_clients LIMIT 0;');
  const materials = exists('SELECT id FROM catalog_materials LIMIT 0;');
  if (clients !== materials) throw new Error('Cadastros parcialmente migrados. Revisão manual necessária.');
  if (!clients) apply('0001_serious_gravity.sql');

  if (!exists('SELECT density FROM items LIMIT 0;')) apply('0002_rich_korvac.sql');

  const characteristic = exists('SELECT characteristic FROM items LIMIT 0;');
  const usageDate = exists('SELECT usage_date FROM items LIMIT 0;');
  if (characteristic !== usageDate) throw new Error('Campos de rastreabilidade parcialmente migrados. Revisão manual necessária.');
  if (!characteristic) apply('0003_rastreabilidade_desktop.sql');

  if (!exists('SELECT characteristic, usage_date FROM items LIMIT 0;')) {
    throw new Error('Verificação final falhou. Confira o log antes de iniciar o programa.');
  }
    // Migração 0004: OPs vinculadas aos planos de corte.
  if (!exists('SELECT production_orders FROM reservations LIMIT 0;')) {
    apply('0004_nappy_dark_phoenix.sql');
  }

  if (!exists('SELECT production_orders FROM reservations LIMIT 0;')) {
    throw new Error('Falha ao verificar a coluna de OPs. Confira o banco local.');
  }
  console.log('\nBanco D1 LOCAL pronto. Agora execute: npm.cmd run dev');
  console.log('Nenhum banco remoto ou da empresa foi acessado.');
} catch (error) {
  console.error('\nERRO:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
