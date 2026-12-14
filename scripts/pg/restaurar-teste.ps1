# Estoque de Chapas — TESTE DE RESTAURAÇÃO de um backup (prova que o backup serve). Não toca no banco de produção:
# restaura num banco separado cujo nome precisa terminar em "_restore_teste" (recriado a cada teste).
# Uso no servidor (mensal, por exemplo; senha do usuário postgres no pgpass.conf):
#   powershell -ExecutionPolicy Bypass -File C:\EstoqueChapas\app\scripts\pg\restaurar-teste.ps1 -Arquivo D:\Backups\EstoqueChapas\estoque_chapas_20261025_020000.dump
# O que faz: confere o SHA-256 do arquivo (.sha256 ao lado), recria o banco de teste, restaura com pg_restore,
# conta as linhas de cada tabela, roda a auditoria de integridade (só leitura) e, por padrão, apaga o banco de
# teste no fim (use -Manter para inspecionar). Registra o resultado no backup.log da pasta do arquivo.
param(
  [Parameter(Mandatory = $true)][string]$Arquivo,
  [string]$BancoTeste = 'estoque_chapas_restore_teste',
  [string]$PgBin = 'C:\Program Files\PostgreSQL\17\bin',
  [string]$Servidor = '127.0.0.1',
  [int]$Porta = 5432,
  [string]$Usuario = 'postgres',
  [string]$App = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
  [switch]$Manter
)
$ErrorActionPreference = 'Stop'
if ($BancoTeste -notmatch '^estoque_chapas_[a-z0-9_]*restore_teste$') { Write-Host "ERRO: o banco de teste precisa se chamar estoque_chapas_..._restore_teste (recebido: $BancoTeste)."; exit 1 }
$psql = Join-Path $PgBin 'psql.exe'; $pgRestore = Join-Path $PgBin 'pg_restore.exe'
foreach ($e in $psql, $pgRestore) { if (-not (Test-Path $e)) { Write-Host "ERRO: não encontrado: $e"; exit 1 } }
if (-not (Test-Path $Arquivo)) { Write-Host "ERRO: backup não encontrado: $Arquivo"; exit 1 }
$registro = Join-Path (Split-Path -Parent $Arquivo) 'backup.log'
function Registrar([string]$status, [string]$detalhe) {
  Add-Content -Path $registro -Value ("{0}`t{1}`t{2}`t{3}" -f (Get-Date -Format 's'), $status, $BancoTeste, $detalhe) -Encoding UTF8
  Write-Host "$status $detalhe"
}
function Sql([string]$banco, [string]$comando) {
  $r = & $psql -h $Servidor -p $Porta -U $Usuario -d $banco -w -v ON_ERROR_STOP=1 -At -c $comando
  if ($LASTEXITCODE -ne 0) { throw "psql falhou ($LASTEXITCODE): $comando" }
  return $r
}

$criado = $false
try {
  $nome = Split-Path -Leaf $Arquivo
  if (Test-Path "$Arquivo.sha256") {
    $esperado = ((Get-Content "$Arquivo.sha256" -Raw).Trim() -split '\s+')[0]
    $atual = (Get-FileHash -Algorithm SHA256 $Arquivo).Hash
    if ($esperado -ne $atual) { throw "SHA-256 diferente do registrado (arquivo corrompido ou alterado): $atual <> $esperado" }
    Write-Host "ok     SHA-256 confere ($($atual.Substring(0,16))…)"
  } else { Write-Host "AVISO  sem arquivo .sha256: integridade do arquivo não conferida" }

  Sql 'postgres' "DROP DATABASE IF EXISTS $BancoTeste WITH (FORCE)" | Out-Null
  Sql 'postgres' "CREATE DATABASE $BancoTeste ENCODING 'UTF8' TEMPLATE template0" | Out-Null
  $criado = $true
  & $pgRestore -h $Servidor -p $Porta -U $Usuario -w -d $BancoTeste --no-owner --no-acl --exit-on-error $Arquivo
  if ($LASTEXITCODE -ne 0) { throw "pg_restore terminou com código $LASTEXITCODE" }
  Write-Host "ok     restaurado em $BancoTeste"

  $contagens = Sql $BancoTeste "SELECT string_agg(t || '=' || n, ' ' ORDER BY t) FROM (SELECT 'lots' t, count(*) n FROM lots UNION ALL SELECT 'items', count(*) FROM items UNION ALL SELECT 'reservations', count(*) FROM reservations UNION ALL SELECT 'returns', count(*) FROM returns UNION ALL SELECT 'events', count(*) FROM events UNION ALL SELECT 'catalogos', (SELECT count(*) FROM catalog_clients)+(SELECT count(*) FROM catalog_materials)+(SELECT count(*) FROM catalog_alloys)+(SELECT count(*) FROM catalog_thicknesses) UNION ALL SELECT 'migracoes', count(*) FROM schema_migrations) x"
  Write-Host "ok     linhas: $contagens"
  $gatilhos = Sql $BancoTeste "SELECT count(*) FROM pg_trigger WHERE tgrelid='events'::regclass AND NOT tgisinternal"
  Write-Host "ok     gatilhos do histórico restaurados: $gatilhos"

  # Auditoria de integridade (só leitura), com as mesmas regras usadas na migração.
  $antes = @{}; foreach ($v in 'DATABASE_URL', 'PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE') { $antes[$v] = [Environment]::GetEnvironmentVariable($v) }
  try {
    $env:DATABASE_URL = $null; $env:PGHOST = $Servidor; $env:PGPORT = "$Porta"; $env:PGUSER = $Usuario; $env:PGDATABASE = $BancoTeste
    & node (Join-Path $App 'scripts\pg\auditoria-integridade.mjs') | Out-Host
    $codigoAuditoria = $LASTEXITCODE
  } finally { foreach ($v in $antes.Keys) { [Environment]::SetEnvironmentVariable($v, $antes[$v]) } }
  if ($codigoAuditoria -ne 0) { throw "auditoria de integridade com violações ou erro (código $codigoAuditoria)" }
  Registrar 'RESTAURACAO-OK' "$nome -> $BancoTeste; $contagens; auditoria sem violações"
  $resultado = 0
} catch {
  Registrar 'RESTAURACAO-FALHA' "$(Split-Path -Leaf $Arquivo): $($_.Exception.Message)"
  $resultado = 1
} finally {
  if ($criado -and -not $Manter) {
    try { Sql 'postgres' "DROP DATABASE IF EXISTS $BancoTeste WITH (FORCE)" | Out-Null; Write-Host "ok     banco de teste $BancoTeste apagado" } catch { Write-Host "AVISO  não consegui apagar $BancoTeste" }
  }
}
exit $resultado
