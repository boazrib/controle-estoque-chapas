// Estoque de Chapas — cifra um arquivo de backup (ex.: .dump do pg_dump) para guardar em mídia removível (pendrive FAT32
// não tem controle de acesso por usuário). AES-256-GCM com chave derivada da senha por scrypt (N=2^17, r=8, p=1);
// o GCM também detecta qualquer alteração no arquivo cifrado. Formato: "LPENC1" | sal(16) | iv(12) | dados | tag(16).
// A senha vem de ESTOQUE_CHAPAS_SENHA_BACKUP (nunca é impressa nem gravada). Decifrar: decifrar-backup.mjs.
// Uso: node scripts/pg/cifrar-backup.mjs <arquivo> <arquivo.enc>
import {createCipheriv, randomBytes, scryptSync} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';

export const MAGICO = Buffer.from('LPENC1');
export const derivar = (senha, sal) => scryptSync(senha, sal, 32, {N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024});

const [origem, destino] = process.argv.slice(2), senha = process.env.ESTOQUE_CHAPAS_SENHA_BACKUP ?? '';
if (!origem || !destino) { console.error('Uso: node cifrar-backup.mjs <arquivo> <arquivo.enc>'); process.exit(2); }
if (senha.length < 16) { console.error('Defina ESTOQUE_CHAPAS_SENHA_BACKUP com pelo menos 16 caracteres.'); process.exit(2); }
if (existsSync(destino)) { console.error('Já existe (nada foi sobrescrito): ' + destino); process.exit(2); }
const sal = randomBytes(16), iv = randomBytes(12), c = createCipheriv('aes-256-gcm', derivar(senha, sal), iv);
const dados = Buffer.concat([c.update(readFileSync(origem)), c.final()]);
writeFileSync(destino, Buffer.concat([MAGICO, sal, iv, dados, c.getAuthTag()]), {flag: 'wx'});
console.log('cifrado: ' + destino);
