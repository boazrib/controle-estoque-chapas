# Estoque de Chapas — (re)cria o banco DESCARTÁVEL estoque_chapas_e2e_teste no PostgreSQL portátil de desenvolvimento,
# com os mesmos papéis e privilégios da produção (ver db\postgres\criar-banco-e-usuarios.sql):
#   estoque_chapas_teste_owner : dono; aplica migrações e carrega a linha de base (dados de TESTE, 111 linhas);
#   estoque_chapas_teste_app   : usado pelo app no ensaio; só SELECT, INSERT e UPDATE.
# Só funciona na porta 55432 do cluster .pg-dev e só apaga o banco de nome exato estoque_chapas_e2e_teste.
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if ($raiz -ne 'C:\Projetos\estoque-chapas-local') { throw "Recusado: projeto inesperado ($raiz)." }
Set-Location $raiz
$psql = Join-Path $raiz '.pg-dev\pgsql\bin\psql.exe'
$arqSenhas = Join-Path $raiz '.pg-dev\segredos\senhas.json'
$s = Get-Content $arqSenhas -Raw | ConvertFrom-Json
if (-not $s.estoque_chapas_teste_app) {
  $abc = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $buf = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buf)
  $s | Add-Member -NotePropertyName estoque_chapas_teste_app -NotePropertyValue (-join ($buf | ForEach-Object { $abc[$_ % $abc.Length] }))
  ($s | ConvertTo-Json) | Set-Content -Path $arqSenhas -Encoding ascii
}

$sql = @"
\set ON_ERROR_STOP 1
DROP DATABASE IF EXISTS estoque_chapas_e2e_teste WITH (FORCE);
DO `$`$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'estoque_chapas_teste_app') THEN
    CREATE ROLE estoque_chapas_teste_app LOGIN PASSWORD '$($s.estoque_chapas_teste_app)' CONNECTION LIMIT 30;
  END IF;
END `$`$;
CREATE DATABASE estoque_chapas_e2e_teste OWNER estoque_chapas_teste_owner ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE estoque_chapas_e2e_teste FROM PUBLIC;
GRANT CONNECT ON DATABASE estoque_chapas_e2e_teste TO estoque_chapas_teste_app;
\connect estoque_chapas_e2e_teste
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO estoque_chapas_teste_owner;
GRANT USAGE ON SCHEMA public TO estoque_chapas_teste_app;
ALTER DEFAULT PRIVILEGES FOR ROLE estoque_chapas_teste_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO estoque_chapas_teste_app;
ALTER ROLE estoque_chapas_teste_app IN DATABASE estoque_chapas_e2e_teste SET statement_timeout = '15s';
ALTER ROLE estoque_chapas_teste_app IN DATABASE estoque_chapas_e2e_teste SET idle_in_transaction_session_timeout = '30s';
"@
$tmp = Join-Path $raiz '.pg-dev\segredos\e2e.tmp.sql'
[IO.File]::WriteAllText($tmp, $sql, (New-Object Text.UTF8Encoding $false))
$env:PGPASSWORD = $s.postgres
try {
  & $psql -X -q -h 127.0.0.1 -p 55432 -U postgres -d postgres -f $tmp
  if ($LASTEXITCODE -ne 0) { throw "psql falhou ($LASTEXITCODE)." }
} finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue; Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }

# Linha de base: só COPIADA (SHA-256 conferido) para testes\saida; a migração lê a cópia.
$base = Join-Path $raiz 'dados-teste\linha-base\estoque-chapas-teste-inicial.sqlite'
$pasta = Join-Path $raiz ('testes\saida\e2e-' + (Get-Date -Format 'yyyyMMddHHmmss'))
New-Item -ItemType Directory $pasta | Out-Null
$copia = Join-Path $pasta 'base-e2e.sqlite'
$h0 = (Get-FileHash $base).Hash
Copy-Item $base $copia
if ((Get-FileHash $copia).Hash -ne $h0 -or (Get-FileHash $base).Hash -ne $h0) { throw 'Cópia da linha de base divergente.' }

$env:DATABASE_URL = "postgresql://estoque_chapas_teste_owner:$($s.estoque_chapas_teste_owner)@127.0.0.1:55432/estoque_chapas_e2e_teste"
try {
  & npm.cmd run pg:migrar-dados -- --origem $copia --relatorio (Join-Path $pasta 'relatorio-migracao.json')
  if ($LASTEXITCODE -ne 0) { throw "migração falhou ($LASTEXITCODE)." }
} finally { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue }
Write-Host "Banco estoque_chapas_e2e_teste pronto (linha de base $($h0.Substring(0,16))…). Pasta: $pasta"
