# Estoque de Chapas — backup do PostgreSQL (pg_dump, formato custom), com verificação e registro.
# Uso no servidor (agendado diariamente; senha no pgpass.conf do usuário que roda a tarefa, nunca na linha de comando):
#   powershell -ExecutionPolicy Bypass -File C:\EstoqueChapas\app\scripts\pg\backup.ps1 -Destino D:\Backups\EstoqueChapas
# O que faz:
#   1. gera estoque_chapas_AAAAMMDD_HHMMSS.dump (nunca sobrescreve: recusa se o nome já existir);
#   2. confere o arquivo com pg_restore --list (todas as tabelas do Estoque de Chapas precisam estar lá);
#   3. grava o SHA-256 ao lado (.sha256) e uma linha em backup.log;
#   4. retenção: só apaga backups antigos se -RetencaoDias for informado, e sempre mantém os -ManterNoMinimo mais recentes.
# Saída 0 = backup conferido; 1 = falha (nada parcial fica com o nome final).
param(
  [Parameter(Mandatory = $true)][string]$Destino,
  [string]$PgBin = 'C:\Program Files\PostgreSQL\17\bin',
  [string]$Servidor = '127.0.0.1',
  [int]$Porta = 5432,
  [string]$Usuario = 'estoque_chapas_owner',
  [string]$Banco = 'estoque_chapas',
  [int]$RetencaoDias = 0,
  [int]$ManterNoMinimo = 14
)
$ErrorActionPreference = 'Stop'
$tabelas = 'lots', 'items', 'reservations', 'returns', 'events', 'catalog_clients', 'catalog_materials', 'catalog_alloys', 'catalog_thicknesses', 'schema_migrations'
$pgDump = Join-Path $PgBin 'pg_dump.exe'; $pgRestore = Join-Path $PgBin 'pg_restore.exe'
if (-not (Test-Path $pgDump) -or -not (Test-Path $pgRestore)) { Write-Host "ERRO: pg_dump/pg_restore não encontrados em $PgBin"; exit 1 }
if ($Banco -notmatch '^[a-z_][a-z0-9_]*$') { Write-Host "ERRO: nome de banco inválido: $Banco"; exit 1 }
New-Item -ItemType Directory -Force -Path $Destino | Out-Null
$registro = Join-Path $Destino 'backup.log'
function Registrar([string]$status, [string]$detalhe) {
  $linha = "{0}`t{1}`t{2}`t{3}" -f (Get-Date -Format 's'), $status, $Banco, $detalhe
  Add-Content -Path $registro -Value $linha -Encoding UTF8
  Write-Host "$status $detalhe"
}

$nome = '{0}_{1}.dump' -f $Banco, (Get-Date -Format 'yyyyMMdd_HHmmss')
$final = Join-Path $Destino $nome; $parcial = "$final.parcial"
if ((Test-Path $final) -or (Test-Path $parcial)) { Registrar 'FALHA' "já existe $nome (nada foi sobrescrito)"; exit 1 }
try {
  & $pgDump -h $Servidor -p $Porta -U $Usuario -d $Banco -Fc --no-password -f $parcial
  if ($LASTEXITCODE -ne 0) { throw "pg_dump terminou com código $LASTEXITCODE" }
  $lista = & $pgRestore --list $parcial
  if ($LASTEXITCODE -ne 0) { throw "pg_restore --list não leu o arquivo (código $LASTEXITCODE)" }
  $faltando = @($tabelas | Where-Object { $t = $_; -not ($lista | Where-Object { $_ -match "TABLE DATA public $t " }) })
  if ($faltando.Count) { throw ('tabelas ausentes no backup: ' + ($faltando -join ', ')) }
  Move-Item -Path $parcial -Destination $final
  $hash = (Get-FileHash -Algorithm SHA256 $final).Hash
  Set-Content -Path "$final.sha256" -Value "$hash  $nome" -Encoding ASCII
  $tam = (Get-Item $final).Length
  Registrar 'OK' ("{0} {1} bytes sha256 {2}" -f $nome, $tam, $hash)
} catch {
  if (Test-Path $parcial) { Remove-Item -LiteralPath $parcial -Force }
  Registrar 'FALHA' $_.Exception.Message
  exit 1
}

# Retenção (opcional): só arquivos deste banco, com o padrão de nome deste script, e nunca os mais recentes.
if ($RetencaoDias -gt 0) {
  $todos = @(Get-ChildItem -Path $Destino -File -Filter "$Banco`_*.dump" | Where-Object { $_.Name -match "^$Banco`_\d{8}_\d{6}\.dump$" } | Sort-Object Name -Descending)
  $antigos = @($todos | Select-Object -Skip $ManterNoMinimo | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$RetencaoDias) })
  foreach ($a in $antigos) {
    Remove-Item -LiteralPath $a.FullName -Force
    if (Test-Path "$($a.FullName).sha256") { Remove-Item -LiteralPath "$($a.FullName).sha256" -Force }
    Registrar 'RETENCAO' "apagado $($a.Name) (mais de $RetencaoDias dias)"
  }
}
exit 0
