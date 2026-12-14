-- Estoque de Chapas — criação de bancos e usuários no PostgreSQL.
-- Executar UMA vez, como superusuário (postgres), no psql:
--   psql -U postgres -h 127.0.0.1 -f criar-banco-e-usuarios.sql
-- Antes, troque TODAS as senhas marcadas com <...> por senhas fortes e guarde-as fora deste arquivo.
-- NÃO salve este arquivo com as senhas preenchidas.
--
-- Papéis (privilégio mínimo):
--   estoque_chapas_owner : dono das tabelas; usado só para aplicar migrações e migrar dados.
--   estoque_chapas_app   : usado pelo aplicativo; só SELECT, INSERT e UPDATE (o app nunca apaga linhas nem altera o esquema).
--   *_teste           : os mesmos papéis para o banco de testes estoque_chapas_teste.

-- ===== Produção
CREATE ROLE estoque_chapas_owner LOGIN PASSWORD '<senha-forte-owner>';
CREATE ROLE estoque_chapas_app   LOGIN PASSWORD '<senha-forte-app>' CONNECTION LIMIT 30;
CREATE DATABASE estoque_chapas OWNER estoque_chapas_owner ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE estoque_chapas FROM PUBLIC;
GRANT CONNECT ON DATABASE estoque_chapas TO estoque_chapas_app;

\connect estoque_chapas
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO estoque_chapas_owner;
GRANT USAGE ON SCHEMA public TO estoque_chapas_app;
-- Tabelas criadas depois pelo owner (migrações) já nascem com os privilégios do app:
ALTER DEFAULT PRIVILEGES FOR ROLE estoque_chapas_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO estoque_chapas_app;
-- Limites de segurança da sessão do app (o código também define statement_timeout):
ALTER ROLE estoque_chapas_app IN DATABASE estoque_chapas SET statement_timeout = '15s';
ALTER ROLE estoque_chapas_app IN DATABASE estoque_chapas SET idle_in_transaction_session_timeout = '30s';

-- ===== Testes (banco separado; o nome termina em _teste, exigido por testes/pg-real.mjs)
\connect postgres
CREATE ROLE estoque_chapas_teste_owner LOGIN PASSWORD '<senha-forte-teste>';
CREATE DATABASE estoque_chapas_teste OWNER estoque_chapas_teste_owner ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE estoque_chapas_teste FROM PUBLIC;
-- testes/pg-real.mjs cria e apaga um schema próprio por execução: o owner do banco de testes pode criar schemas.
