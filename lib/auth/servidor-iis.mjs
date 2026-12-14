// Servidor HTTP do Estoque de Chapas atrás do IIS: valida a configuração, sobe o Next em modo de produção e
// põe a camada de entrada (front-iis.mjs) na frente de toda requisição. Usado por scripts\iis\servidor.mjs.
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import next from 'next';
import {CHAVE_REGISTRO, criarFront, descreverCenario, lerConfiguracao} from './front-iis.mjs';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const log = o => console.log(JSON.stringify({momento: new Date().toISOString(), ...o}));
function recusar(motivo) { console.error('[estoque-chapas] O servidor não foi iniciado:\n' + motivo); process.exit(1); }

// sidsProibidos: por padrão, a conta que roda este processo (o pool do IIS) nunca é aceita como usuário.
export async function iniciarServidorIis({sidsProibidos} = {}) {
  if (process.platform !== 'win32') recusar('este servidor só funciona no Windows (token do Windows repassado pelo IIS).');
  const porta = Number(process.env.ASPNETCORE_PORT);
  if (!Number.isInteger(porta) || porta < 1 || porta > 65535) recusar('ASPNETCORE_PORT ausente: o servidor deve ser iniciado pelo IIS (ASP.NET Core Module).');

  const app = next({dev: false, dir: raiz, hostname: '127.0.0.1', port: porta});
  await app.prepare();
  // Validação DEPOIS do prepare(): o Next carrega os arquivos .env nesse momento, e um .env.local de teste
  // esquecido na pasta (ESTOQUE_CHAPAS_MODO=teste-local) precisa impedir a subida.
  let config;
  try { config = lerConfiguracao(process.env); } catch (e) { recusar(e.message); }
  const {lerToken, fecharHandle, sidDoProcesso} = await import('./windows-token.mjs');

  const registro = new Map();
  globalThis[CHAVE_REGISTRO] = registro;
  const responder = app.getRequestHandler();
  const servidor = http.createServer(criarFront({
    config, lerToken, fecharHandle, registro, log,
    sidsProibidos: sidsProibidos ?? new Set([sidDoProcesso()]),
    proximo: (req, res) => responder(req, res),
    aoDesligar: () => desligar('pedido do IIS'),
  }));
  servidor.headersTimeout = 30_000;
  servidor.requestTimeout = 120_000;

  let desligando = false;
  function desligar(motivo) {
    if (desligando) return; desligando = true;
    log({evento: 'servidor_desligando', motivo});
    servidor.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  }
  process.on('SIGINT', () => desligar('SIGINT'));
  process.on('SIGTERM', () => desligar('SIGTERM'));

  servidor.listen(porta, '127.0.0.1', () => log({evento: 'servidor_iniciado', endereco: '127.0.0.1', porta,
    dominios: [...config.dominios], origens: [...config.origens], grupoAcesso: config.grupoAcesso, papeisConfigurados: !!config.papeis,
    ...descreverCenario(config, process.env.COMPUTERNAME), banco: process.env.ESTOQUE_CHAPAS_DB === 'postgres' ? 'postgres' : 'sqlite'}));
  return servidor;
}
