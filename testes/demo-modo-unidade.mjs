// Testes de unidade do modo DEMONSTRAÇÃO no próprio app (lib/auth/usuario.ts e lib/db/index.ts), sem servidor.
// Uso: node --import ./testes/resolver-ts.mjs testes/demo-modo-unidade.mjs
// Só cria e apaga uma pasta temporária; não toca em bancos do projeto.
import {spawn} from 'node:child_process';
import {mkdirSync, rmSync, writeFileSync, copyFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import {ok, igual, teste, falha, resultadosDosTestes} from './apoio.mjs';
import {obterUsuario, origemValida} from '../lib/auth/usuario.ts';

const T = path.join(os.tmpdir(), 'ec-demo-unidade-' + Date.now()), PKG = path.join(T, 'Pacote com espaço e acentuação — Demonstração');
mkdirSync(path.join(PKG, 'dados', 'trabalho'), {recursive: true});
writeFileSync(path.join(PKG, '.estoque-chapas-demonstracao'), 'x');
const banco = path.join(PKG, 'dados', 'trabalho', 'demonstracao.sqlite');
const c = new DatabaseSync(banco); c.exec('CREATE TABLE t(x)'); c.close();
const ENV0 = {...process.env};
const ambiente = (extra) => { for (const k of Object.keys(process.env)) if (/^(ESTOQUE_CHAPAS_|DATABASE_URL|PGHOST)/.test(k)) delete process.env[k];
  Object.assign(process.env, {ESTOQUE_CHAPAS_MODO: 'demonstracao', ESTOQUE_CHAPAS_BIND: '127.0.0.1', ESTOQUE_CHAPAS_DEMO_PORTA: '3210', ESTOQUE_CHAPAS_DEMO_RAIZ: PKG}, extra); };
const req = (host, h = {}) => new Request('http://127.0.0.1:3210/api/sessao', {headers: {host, ...h}});
// lib/db guarda a conexão em memória: cada cenário de banco usa um módulo novo.
let n = 0; const db = async () => (await import('../lib/db/index.ts?c=' + (++n))).database();

try {
  await teste('U1: identidade "Demonstração" só com o Host do pacote e servidor em 127.0.0.1', async () => {
    ambiente();
    const u = await obterUsuario(req('127.0.0.1:3210'));
    igual([u?.origem, u?.login, u?.papeis], ['demonstracao', 'Demonstração', ['acesso-total']], 'identidade');
    ok(await obterUsuario(req('localhost:3210')), 'localhost na mesma porta');
    for (const h of ['evil.example:3210', '127.0.0.1:3211', '192.168.0.10:3210', '127.0.0.1']) igual(await obterUsuario(req(h)), null, 'Host recusado: ' + h);
    ambiente({ESTOQUE_CHAPAS_BIND: ''}); igual(await obterUsuario(req('127.0.0.1:3210')), null, 'sem ESTOQUE_CHAPAS_BIND=127.0.0.1: recusado');
    ambiente({ESTOQUE_CHAPAS_AUTH: 'iis-windows'}); igual(await obterUsuario(req('127.0.0.1:3210')), null, 'junto com o modo IIS: ninguém entra');
    ambiente({ESTOQUE_CHAPAS_MODO: 'outro'}); igual(await obterUsuario(req('127.0.0.1:3210')), null, 'modo desconhecido: ninguém entra');
  });
  await teste('U2: origem das gravações (CSRF) segue a regra do teste local: http e o mesmo Host', async () => {
    ambiente();
    ok(origemValida(new Request('http://127.0.0.1:3210/', {method: 'POST', headers: {host: '127.0.0.1:3210', origin: 'http://127.0.0.1:3210'}})), 'mesma origem');
    ok(!origemValida(new Request('http://127.0.0.1:3210/', {method: 'POST', headers: {host: '127.0.0.1:3210', origin: 'http://evil.example'}})), 'outra origem');
    ok(!origemValida(new Request('http://127.0.0.1:3210/', {method: 'POST', headers: {host: '127.0.0.1:3210', origin: 'http://127.0.0.1:3210', 'sec-fetch-site': 'cross-site'}})), 'cross-site');
  });
  await teste('U3: banco só o fictício do pacote; PostgreSQL recusado no modo demonstração', async () => {
    ambiente(); const d = await db(); ok(await d.prepare('SELECT count(*) n FROM t').first(), 'abre o banco do pacote');
    for (const extra of [{ESTOQUE_CHAPAS_DB: 'postgres'}, {DATABASE_URL: 'postgresql://usuario@10.0.0.1/x'}, {PGHOST: 'servidor'}]) { ambiente(extra); await falha(db(), /indisponível/, 'recusado: ' + Object.keys(extra)[0]); }
    ambiente({ESTOQUE_CHAPAS_DEMO_RAIZ: T}); await falha(db(), /indisponível/, 'pasta sem a marca do pacote');
    ambiente({ESTOQUE_CHAPAS_DEMO_RAIZ: 'dados'}); await falha(db(), /indisponível/, 'caminho relativo');
    const outro = path.join(T, 'backups-x'); mkdirSync(path.join(outro, 'dados', 'trabalho'), {recursive: true}); writeFileSync(path.join(outro, '.estoque-chapas-demonstracao'), 'x'); copyFileSync(banco, path.join(outro, 'dados', 'trabalho', 'demonstracao.sqlite'));
    ambiente({ESTOQUE_CHAPAS_DEMO_RAIZ: outro}); await falha(db(), /indisponível/, 'pasta proibida (backups)');
    const vazio = path.join(T, 'sem-banco'); mkdirSync(vazio); writeFileSync(path.join(vazio, '.estoque-chapas-demonstracao'), 'x');
    ambiente({ESTOQUE_CHAPAS_DEMO_RAIZ: vazio}); await falha(db(), /indisponível/, 'banco inexistente não é criado');
  });
} finally {
  for (const k of Object.keys(process.env)) if (!(k in ENV0)) delete process.env[k]; Object.assign(process.env, ENV0);
  // A conexão SQLite do módulo lib/db fica aberta até o processo sair: a pasta é apagada logo depois dele.
  try { rmSync(T, {recursive: true, force: true}); } catch {
    spawn('cmd.exe', ['/d', '/c', `ping -n 3 127.0.0.1 >nul & rmdir /s /q "${T}"`], {detached: true, stdio: 'ignore', windowsHide: true}).unref(); }
}
const res = resultadosDosTestes(), f = res.filter(r => r.falha);
console.log(`\nModo demonstração (unidade): ${res.length - f.length}/${res.length} testes aprovados, ${res.reduce((a, r) => a + r.verificacoes, 0)} verificações.`);
process.exitCode = f.length ? 1 : 0;
