# Estoque de Chapas — prepara um PostgreSQL PORTÁTIL de desenvolvimento (só no PC de desenvolvimento).
# Sem instalador, sem serviço do Windows, sem administrador. Tudo fica em .pg-dev\ dentro do projeto:
#   .pg-dev\pgsql\    binários oficiais (zip da EDB, PostgreSQL 17.11)
#   .pg-dev\data\     cluster de desenvolvimento (initdb)
#   .pg-dev\segredos\ senhas geradas aleatoriamente (acesso só do usuário atual; nunca impressas)
# Escuta só em 127.0.0.1, porta 55432, autenticação scram-sha-256.
# Recusa rodar se o cluster já existir (não sobrescreve nada).
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if ($raiz -ne 'C:\Projetos\estoque-chapas-local') { throw "Recusado: projeto inesperado ($raiz)." }
$base = Join-Path $raiz '.pg-dev'
$bin = Join-Path $base 'pgsql\bin'
$data = Join-Path $base 'data'
$seg = Join-Path $base 'segredos'
$porta = 55432
if (-not (Test-Path (Join-Path $bin 'initdb.exe'))) { throw "Binários não encontrados em $bin." }
if (Test-Path $data) { throw "Recusado: $data já existe." }

function Nova-Senha {
  $abc = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $buf = New-Object byte[] 32; $rng.GetBytes($buf)
  -join ($buf | ForEach-Object { $abc[$_ % $abc.Length] })
}

# Pasta de segredos: sem herança, só o usuário atual.
New-Item -ItemType Directory -Force $seg | Out-Null
& icacls.exe $seg /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'icacls falhou.' }

$senhas = [ordered]@{
  postgres                = Nova-Senha
  estoque_chapas_owner       = Nova-Senha
  estoque_chapas_app         = Nova-Senha
  estoque_chapas_teste_owner = Nova-Senha
}
$arqSenhas = Join-Path $seg 'senhas.json'
($senhas | ConvertTo-Json) | Set-Content -Path $arqSenhas -Encoding ascii

# initdb lê a senha do superusuário de um arquivo temporário, apagado logo depois.
$pw = Join-Path $seg 'pw-initdb.tmp'
Set-Content -Path $pw -Value $senhas.postgres -Encoding ascii -NoNewline
try {
  & (Join-Path $bin 'initdb.exe') -D $data -U postgres --pwfile=$pw -E UTF8 --auth=scram-sha-256 | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "initdb falhou ($LASTEXITCODE)." }
} finally { Remove-Item $pw -Force -ErrorAction SilentlyContinue }

# Só local: endereço, porta e pg_hba restritos a 127.0.0.1/::1.
$conf = Join-Path $data 'postgresql.conf'
Add-Content -Path $conf -Encoding ascii -Value @"

# ---- Estoque de Chapas (desenvolvimento)
listen_addresses = '127.0.0.1'
port = $porta
password_encryption = 'scram-sha-256'
max_connections = 50
log_destination = 'stderr'
logging_collector = on
log_directory = 'log'
log_line_prefix = '%m [%p] %u@%d '
log_lock_waits = on
deadlock_timeout = '200ms'
"@
$hba = Join-Path $data 'pg_hba.conf'
Set-Content -Path $hba -Encoding ascii -Value @"
# Estoque de Chapas (desenvolvimento): só conexões locais por TCP, com senha scram-sha-256.
# TYPE  DATABASE  USER  ADDRESS        METHOD
host    all       all   127.0.0.1/32   scram-sha-256
host    all       all   ::1/128        scram-sha-256
"@
Write-Host "Cluster criado em $data (porta $porta). Senhas em $arqSenhas (não exibidas)."
