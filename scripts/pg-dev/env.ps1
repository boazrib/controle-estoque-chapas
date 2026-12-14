# Estoque de Chapas — define DATABASE_URL para o PostgreSQL portátil de desenvolvimento, SEM imprimir a senha.
# Uso (dot-source): . scripts\pg-dev\env.ps1 -papel estoque_chapas_teste_owner -banco estoque_chapas_teste
param(
  [ValidateSet('postgres', 'estoque_chapas_owner', 'estoque_chapas_app', 'estoque_chapas_teste_owner', 'estoque_chapas_teste_app')][string]$papel = 'estoque_chapas_teste_owner',
  [string]$banco = 'estoque_chapas_teste'
)
$raizPgDev = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$senhasPgDev = Get-Content (Join-Path $raizPgDev '.pg-dev\segredos\senhas.json') -Raw | ConvertFrom-Json
$env:DATABASE_URL = "postgresql://${papel}:$($senhasPgDev.$papel)@127.0.0.1:55432/$banco"
Remove-Variable senhasPgDev
Write-Host "DATABASE_URL definida: papel=$papel banco=$banco porta=55432"
