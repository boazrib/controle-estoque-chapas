// Conferência SOMENTE LEITURA da configuração de autenticação do Estoque de Chapas, ANTES de ligar o site no IIS.
// Lê as variáveis do web.config, valida com o mesmo código do servidor (lib/auth/front-iis.mjs), diz qual cenário
// está configurado (contas do domínio ou contas locais do servidor) e confere no Windows DESTE computador se o
// domínio, o grupo de acesso e os grupos dos papéis existem. Não cria nem altera nada.
// Uso (no servidor):  node scripts\iis\conferir-configuracao.mjs --web-config C:\EstoqueChapas\app\web.config
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {descreverCenario, lerConfiguracao} from '../../lib/auth/front-iis.mjs';

const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
// --raiz: pasta do app no servidor (padrão: a pasta deste projeto).
const raiz = path.resolve(arg('--raiz') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const arquivo = arg('--web-config') ?? [path.join(raiz, 'web.config'), path.join(raiz, 'deploy', 'iis', 'web.config')].find(existsSync);
const erros = [], avisos = [], ok = [];
const xml = t => t.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

if (!arquivo || !existsSync(arquivo)) { console.error('web.config não encontrado. Use --web-config <caminho>.'); process.exit(1); }
const texto = readFileSync(arquivo, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
const env = {};
for (const m of texto.matchAll(/<environmentVariable\s+name="([^"]+)"\s+value="([^"]*)"\s*\/>/g)) env[m[1]] = xml(m[2]);
if (!/forwardWindowsAuthToken="true"/.test(texto)) erros.push('aspNetCore sem forwardWindowsAuthToken="true": o app não recebe o usuário do Windows.');
if (!/hostingModel="outofprocess"/i.test(texto)) erros.push('aspNetCore precisa de hostingModel="outofprocess" (o app é Node.js).');
if (/TROCAR/.test(readFileSync(arquivo, 'utf8')) && /value="(EMPRESA|https:\/\/estoquechapas\.empresa\.local)"/.test(texto)) avisos.push('O web.config ainda tem valores de exemplo (EMPRESA, estoquechapas.empresa.local).');
if (existsSync(path.join(raiz, '.env.local'))) erros.push(`Existe ${path.join(raiz, '.env.local')} (modo de teste local): o servidor se recusaria a subir.`);

let config = null;
try { config = lerConfiguracao({...env, ASPNETCORE_PORT: '1', ASPNETCORE_TOKEN: 'x'.repeat(32)}); ok.push('variáveis válidas para o servidor'); }
catch (e) { erros.push(...e.message.split('\n')); }

if (config) {
  const {cenario, avisos: a} = descreverCenario(config, process.env.COMPUTERNAME);
  avisos.push(...a);
  ok.push({dominio: 'cenário: contas do DOMÍNIO (Active Directory)', 'contas-locais': `cenário: contas LOCAIS deste servidor (${process.env.COMPUTERNAME}), sem domínio`, misto: 'cenário: MISTO (domínio e contas locais)'}[cenario]);
  let w = null;
  try { w = await import('../../lib/auth/windows-token.mjs'); } catch (e) { avisos.push('Não foi possível consultar o Windows (koffi): ' + e.message); }
  if (w) {
    for (const d of config.dominios) {
      const c = w.procurarConta(d);
      if (c && c.tipo === 3) ok.push(`domínio/computador "${d}" reconhecido por este servidor`);
      else erros.push(`"${d}" não é um domínio conhecido por este servidor${String(process.env.COMPUTERNAME).toLowerCase() === d ? '' : ' (o servidor está no domínio? com contas locais, use o nome do computador)'}.`);
    }
    const conferirGrupo = (g, rotulo) => {
      if (/^S-1-/.test(g)) { ok.push(`${rotulo}: SID ${g} (não conferido por nome)`); return; }
      const c = w.procurarConta(g);
      if (!c) { erros.push(`${rotulo}: "${g}" não existe (crie o grupo antes de ligar o site).`); return; }
      if (![2, 4, 5].includes(c.tipo)) { erros.push(`${rotulo}: "${g}" existe mas é ${c.descricao}, não um grupo.`); return; }
      const dom = g.split('\\')[0].toLowerCase();
      if (!config.dominios.has(dom) && dom !== 'builtin') avisos.push(`${rotulo}: o grupo é de "${dom}", que não está em ESTOQUE_CHAPAS_AD_DOMINIOS.`);
      ok.push(`${rotulo}: "${g}" existe (${c.descricao}, ${c.sid})`);
    };
    conferirGrupo(config.grupoAcesso, 'grupo de acesso');
    if (config.papeis) for (const [papel, grupos] of Object.entries(config.papeis)) for (const g of grupos) conferirGrupo(g, `papel ${papel}`);
  }
  if (!config.papeis) ok.push('papéis por grupo: desligados (todo usuário do grupo de acesso pode tudo, regra atual)');
}

console.log(`Conferência de ${arquivo} (somente leitura)\n`);
for (const x of ok) console.log('ok     ' + x);
for (const x of avisos) console.log('AVISO  ' + x);
for (const x of erros) console.log('ERRO   ' + x);
console.log(`\n${erros.length} erro(s), ${avisos.length} aviso(s). Nada foi alterado.`);
process.exitCode = erros.length ? 1 : 0;
