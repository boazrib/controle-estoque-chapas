// SOMENTE TESTE LOCAL (Fase 2A). NÃO É LOGIN e é PROIBIDO EM PRODUÇÃO.
// Não copiar este arquivo nem o .env.local para o servidor da empresa.
// Coloca uma identidade fixa nos cabeçalhos que app/chatgpt-auth.ts lê, apenas quando:
// ESTOQUE_CHAPAS_MODO=teste-local, LOCAL_USER_EMAIL termina em .invalid, o servidor foi iniciado pelo
// script start:local (ESTOQUE_CHAPAS_BIND=127.0.0.1, que liga só no próprio computador) e o Host é o do
// servidor de teste. A proteção contra acesso pela rede vem da ligação em 127.0.0.1, não do Host.
import {NextResponse, type NextRequest} from 'next/server';

const IDENTITY_HEADERS = ['oai-authenticated-user-id', 'oai-authenticated-user-email',
  'oai-authenticated-user-full-name', 'oai-authenticated-user-full-name-encoding'];
// Valores de Host aceitos (servidor de teste: 127.0.0.1:3000). Isto NÃO prova a origem da conexão —
// qualquer cliente escolhe o Host. Serve para recusar requisições que o navegador envie com outro
// domínio (proteção contra "DNS rebinding"). A garantia real é o servidor ligar só em 127.0.0.1.
// request.nextUrl.hostname não serve aqui: no next start ele vem do endereço do servidor, não do Host.
const ALLOWED_HOSTS = new Set(['127.0.0.1:3000', 'localhost:3000']);

export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers);
  // Nunca confiar em identificação enviada pelo navegador.
  for (const name of IDENTITY_HEADERS) headers.delete(name);
  const email = process.env.LOCAL_USER_EMAIL?.trim() ?? '';
  if (process.env.ESTOQUE_CHAPAS_MODO === 'teste-local'
    && process.env.ESTOQUE_CHAPAS_BIND === '127.0.0.1'
    && /^[^@\s]+@[^@\s]+\.invalid$/i.test(email)
    && ALLOWED_HOSTS.has((request.headers.get('host') ?? '').toLowerCase())) {
    headers.set('oai-authenticated-user-id', 'estoque-chapas-teste-local');
    headers.set('oai-authenticated-user-email', email);
  }
  return NextResponse.next({request: {headers}});
}

export const config = {matcher: '/api/:path*'};
