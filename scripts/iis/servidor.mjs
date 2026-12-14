// Servidor de PRODUÇÃO do Estoque de Chapas atrás do IIS (Windows Authentication + ASP.NET Core Module).
// Quem inicia este arquivo é o IIS (web.config, deploy\iis\web.config), que define ASPNETCORE_PORT e
// ASPNETCORE_TOKEN. Iniciado de outra forma, ele se recusa a subir. Escuta só em 127.0.0.1.
// Pré-requisito: "npm run build:local" já executado.
import {iniciarServidorIis} from '../../lib/auth/servidor-iis.mjs';

await iniciarServidorIis();
