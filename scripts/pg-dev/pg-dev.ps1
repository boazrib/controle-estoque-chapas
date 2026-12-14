# Estoque de Chapas — liga/desliga o PostgreSQL portátil de desenvolvimento (ver preparar.ps1).
# Uso: powershell -File scripts\pg-dev\pg-dev.ps1 iniciar|parar|estado
param([Parameter(Mandatory)][ValidateSet('iniciar', 'parar', 'estado')][string]$acao)
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if ($raiz -ne 'C:\Projetos\estoque-chapas-local') { throw "Recusado: projeto inesperado ($raiz)." }
$bin = Join-Path $raiz '.pg-dev\pgsql\bin'
$data = Join-Path $raiz '.pg-dev\data'
$ctl = Join-Path $bin 'pg_ctl.exe'
if (-not (Test-Path $data)) { throw "Cluster não existe: rode scripts\pg-dev\preparar.ps1." }
switch ($acao) {
  'iniciar' { & $ctl -D $data -l (Join-Path $raiz '.pg-dev\pg_ctl.log') -w -t 60 start }
  'parar'   { & $ctl -D $data -m fast -w -t 60 stop }
  'estado'  { & $ctl -D $data status }
}
exit $LASTEXITCODE
