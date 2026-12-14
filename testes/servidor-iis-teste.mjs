// SOMENTE TESTE (testes\auth-iis-e2e.mjs). NÃO VAI PARA O SERVIDOR (a pasta testes\ não é copiada).
// Igual a scripts\iis\servidor.mjs, com uma única diferença: aceita o token da conta que roda o processo.
// Motivo: no PC de desenvolvimento o "usuário" do teste e o servidor são a mesma sessão do Windows; no IIS
// o servidor roda como a conta do pool e essa regra continua valendo (o E2E também prova isso com o
// servidor de produção). Recusa rodar fora do banco descartável do E2E.
import {iniciarServidorIis} from '../lib/auth/servidor-iis.mjs';

if (!/\/estoque_chapas_e2e_teste(\?|$)/.test(process.env.DATABASE_URL ?? '') || process.env.ESTOQUE_CHAPAS_DB !== 'postgres') {
  console.error('[estoque-chapas] servidor-iis-teste: recusado fora do banco descartável estoque_chapas_e2e_teste.');
  process.exit(1);
}
console.error('[estoque-chapas] ATENÇÃO: servidor de TESTE (aceita a conta do próprio processo). Nunca usar no IIS.');
await iniciarServidorIis({sidsProibidos: new Set()});
