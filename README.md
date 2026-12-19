# Controle de Estoque de Chapas

> **Ganho na prática:** achar uma chapa no estoque levava cerca de **1 hora**; hoje leva cerca de **10 minutos**. O sistema resolveu a localização da matéria-prima e tem um campo para desenhar a chapa (retalho).

Sistema web para controlar o estoque de chapas metálicas e retalhos em uma empresa de corte a laser: da chegada da chapa até o corte, a sobra e a devolução ao cliente, com rastreabilidade de cada movimento.

> Projeto de portfólio. Os dados de exemplo são fictícios e nenhuma senha ou chave real faz parte do repositório: tudo que é sigiloso é lido de variáveis de ambiente.

## Telas

Capturas do modo de demonstração (dados 100% fictícios, gerados por `scripts/demo/gerar-dados.mjs`).

**Estoque:** planilha rastreável de chapas e retalhos, com filtros por coluna, busca e exportação.

![Tela de estoque de materiais](docs/img/estoque.png)

**Recebimento:** entrada de material com cliente, nota fiscal, liga, espessura, medidas e gaveta; área e peso são calculados na hora. O botão "Desenhar" permite informar um retalho com contorno.

![Formulário de recebimento de material](docs/img/recebimento.png)

**Etiqueta:** etiqueta com código de barras do registro, pronta para imprimir pelo navegador.

![Etiqueta do material com código de barras](docs/img/etiqueta.png)

## O que o sistema faz

- **Recebimento:** registra a entrada de chapas com proprietário (cliente ou a própria empresa), nota fiscal e item, material, liga, espessura, medidas, quantidade e local (gavetas no padrão `A-01`).
- **Estoque em planilha:** tabela com filtros por coluna, ordenação, busca, paginação e exportação em CSV; edição de células com regras e registro de auditoria.
- **Reserva para plano de corte:** reserva parte de um lote (ex.: 2 de 6 chapas) e deixa o restante disponível na hora. Lê o XML do plano de corte para conferência.
- **Corte e sobras:** a confirmação do corte baixa o material; a sobra prevista só vira estoque depois da conferência física, guardada ou devolvida ao cliente, sempre ligada à chapa de origem.
- **Retalhos com contorno:** desenho por coordenadas, com cálculo de área e peso pela densidade do material.
- **Etiquetas:** etiqueta com código de barras para impressão pelo navegador.
- **Histórico:** cada movimento fica gravado com data, hora e usuário; o histórico é só de inclusão (não pode ser alterado nem apagado).
- **Cadastros:** proprietários, materiais, ligas e espessuras.

## Tecnologias

- **Front-end:** React 19, Next.js 16 (App Router), TypeScript, Tailwind CSS, componentes no estilo shadcn/ui e ícones Lucide.
- **Banco de dados:** PostgreSQL (produção) com migrações SQL próprias; SQLite/Cloudflare D1 no ambiente de validação, com Drizzle.
- **Back-end:** rotas de API do Next.js com operações transacionais, proteção contra duplicação (`operationId`) e contra CSRF.
- **Autenticação opcional:** Windows Authentication atrás do IIS, com grupos do Active Directory e papéis por ação.
- **Testes:** suíte própria em Node.js com PGlite (PostgreSQL em WebAssembly), testes de API, concorrência, privilégios do banco e navegador.
- **Ferramentas:** migração de dados SQLite → PostgreSQL, backup cifrado (AES-256-GCM) e auditoria de integridade.

## Estrutura

```
app/            telas e rotas da API (app/api/inventory, app/api/sessao)
components/     componentes de interface
db/postgres/    migrações e script de criação de bancos e usuários (com marcadores no lugar das senhas)
drizzle/        migrações do SQLite/D1
lib/            acesso ao banco (SQLite e PostgreSQL) e autenticação
scripts/pg/     migração de dados, backup cifrado, auditoria e conferência de privilégios
scripts/demo/   gerador de banco de demonstração com dados fictícios
testes/         testes automatizados
```

## Como rodar

Pré-requisitos: Node.js 22.13 ou mais novo e um PostgreSQL acessível.

1. Instale as dependências:
   ```bash
   npm ci
   ```
2. Crie o banco e os usuários. Edite `db/postgres/criar-banco-e-usuarios.sql`, troque os marcadores `<senha-forte-...>` por senhas suas (sem salvar o arquivo preenchido) e rode:
   ```bash
   psql -U postgres -h 127.0.0.1 -f db/postgres/criar-banco-e-usuarios.sql
   ```
3. Copie `.env.example` para `.env.local` e preencha `DATABASE_URL` e as demais variáveis.
4. Aplique as migrações (com a conexão do papel dono das tabelas):
   ```bash
   npm run pg:migracoes
   ```
5. Gere o build e inicie no seu computador:
   ```bash
   npm run build:local
   npx next start -H 127.0.0.1 -p 3000
   ```
   Com `ESTOQUE_CHAPAS_MODO=teste-local` e `ESTOQUE_CHAPAS_BIND=127.0.0.1`, o app aceita um usuário fixo de teste apenas em `127.0.0.1`.

## Testes

```bash
npm run test:pg          # suíte principal (PGlite em memória)
npm run test:auth-iis    # autenticação (unidade)
npm run test:pg-real     # contra um PostgreSQL real de testes (banco terminado em _teste)
```

A suíte principal usa um banco SQLite de linha de base em `dados-teste/linha-base/`, que não faz parte do repositório; `scripts/demo/gerar-dados.mjs` gera um banco com dados fictícios. Alguns testes usam recursos do Windows (IIS, Edge) e só rodam nesse sistema.

## Variáveis de ambiente

Veja `.env.example`. As principais:

| Variável | Para que serve |
|---|---|
| `ESTOQUE_CHAPAS_DB` | `postgres` para usar o PostgreSQL |
| `DATABASE_URL` | conexão do PostgreSQL (ou `PGHOST`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`) |
| `ESTOQUE_CHAPAS_MODO` | `teste-local` para testar no próprio computador |
| `ESTOQUE_CHAPAS_AUTH` | `iis-windows` para produção com Windows Authentication |
| `ESTOQUE_CHAPAS_SENHA_BACKUP` | senha usada pelos scripts de backup cifrado |

## Autor

Boaz Ribeiro Loureiro · [github.com/boazrib](https://github.com/boazrib)
