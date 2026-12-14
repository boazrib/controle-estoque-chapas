// Estoque de Chapas — decifra um backup gerado por cifrar-backup.mjs (AES-256-GCM + scrypt). Senha errada ou arquivo
// alterado: recusa sem gravar nada. A senha vem de ESTOQUE_CHAPAS_SENHA_BACKUP ou é pedida no terminal.
// Uso: node scripts/pg/decifrar-backup.mjs <arquivo.enc> <arquivo-de-saida>
// Depois, para restaurar num banco de TESTE: ver docs (INSTALACAO-POSTGRESQL-WINDOWS.md, restaurar-teste.ps1).
import {createDecipheriv, scryptSync} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';

const MAGICO = Buffer.from('LPENC1');
const derivar = (senha, sal) => scryptSync(senha, sal, 32, {N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024});
const [origem, destino] = process.argv.slice(2);
if (!origem || !destino) { console.error('Uso: node decifrar-backup.mjs <arquivo.enc> <arquivo-de-saida>'); process.exit(2); }
if (existsSync(destino)) { console.error('Já existe (nada foi sobrescrito): ' + destino); process.exit(2); }
let senha = process.env.ESTOQUE_CHAPAS_SENHA_BACKUP ?? '';
if (!senha) { const rl = createInterface({input: process.stdin, output: process.stdout}); senha = (await rl.question('Senha do backup: ')).trim(); rl.close(); }
const b = readFileSync(origem);
if (!b.subarray(0, 6).equals(MAGICO)) { console.error('Arquivo não é um backup cifrado do Estoque de Chapas.'); process.exit(1); }
const sal = b.subarray(6, 22), iv = b.subarray(22, 34), tag = b.subarray(b.length - 16), dados = b.subarray(34, b.length - 16);
try {
  const d = createDecipheriv('aes-256-gcm', derivar(senha, sal), iv); d.setAuthTag(tag);
  writeFileSync(destino, Buffer.concat([d.update(dados), d.final()]), {flag: 'wx'});
  console.log('decifrado: ' + destino);
} catch { console.error('Senha incorreta ou arquivo alterado: nada foi gravado.'); process.exit(1); }
