import type { NextConfig } from "next";

// Raiz do build = pasta onde o build roda (o projeto, ou a cópia limpa do pacote). Sem isto, o build do pacote de
// implantação (que roda dentro de saida-implantacao\, no projeto) via dois package-lock.json, escolhia o do projeto como
// raiz ("Next.js inferred your workspace root") e gravava esse caminho do PC no build. Recomendação do próprio Next.
const raiz = { outputFileTracingRoot: process.cwd(), turbopack: { root: process.cwd() } };

// Só no build do PACOTE DE DEMONSTRAÇÃO (pacote de demonstração): saída "standalone" (servidor + só os
// arquivos que ele usa). O build normal (IIS/produção) não muda de formato.
const demonstracao = process.env.ESTOQUE_CHAPAS_BUILD_DEMONSTRACAO === "1";

const nextConfig: NextConfig = demonstracao ? { output: "standalone", ...raiz } : raiz;

export default nextConfig;
