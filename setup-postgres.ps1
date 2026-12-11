<#
.SYNOPSIS
  One-time local setup: creates the PostgreSQL database + tables for this app
  and writes the connection settings to .env.

.DESCRIPTION
  - Asks for the PostgreSQL password (not shown on screen, never printed)
  - Creates the database (default: pls) if it does not exist yet
  - Runs postgres/01_create_database.sql (tables, trigger, view, seed data);
    safe to run again - existing data is kept
  - Writes DATA_BACKEND / VITE_DATA_BACKEND / PG* settings into .env
    (.env is in .gitignore, so the password is never committed)

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\setup-postgres.ps1
  powershell -ExecutionPolicy Bypass -File .\setup-postgres.ps1 -DbUser postgres -Database pls -DbPort 5432
#>
param(
    [string]$DbHost   = 'localhost',
    [int]   $DbPort   = 5432,
    [string]$DbUser   = 'postgres',
    [string]$Database = 'pls'
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# --- find psql.exe ------------------------------------------------------------
$psql = (Get-Command psql.exe -ErrorAction SilentlyContinue).Source
if (-not $psql) {
    $psql = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' -ErrorAction SilentlyContinue |
        Sort-Object { [int]($_.Directory.Parent.Name -replace '\D', '') } -Descending |
        Select-Object -First 1 -ExpandProperty FullName
}
if (-not $psql) { throw 'psql.exe not found. Install PostgreSQL or add its bin folder to PATH.' }
Write-Host "Using $psql"

# --- password -----------------------------------------------------------------
$secure = Read-Host "Password for PostgreSQL user '$DbUser'" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }

$env:PGPASSWORD = $password
$env:PGOPTIONS  = '-c client_min_messages=warning'   # hide "already exists, skipping" notices
$common = @('-h', $DbHost, '-p', "$DbPort", '-U', $DbUser, '-w', '-v', 'ON_ERROR_STOP=1', '-X', '-q')

function Invoke-Psql([string]$db, [string[]]$extra) {
    $out = & $psql @common -d $db @extra 2>&1
    if ($LASTEXITCODE -ne 0) { throw ($out | Out-String) }
    return $out
}

try {
    # --- connection test ------------------------------------------------------
    $ver = Invoke-Psql 'postgres' @('-At', '-c', 'SHOW server_version')
    Write-Host "Connected to PostgreSQL $ver on ${DbHost}:$DbPort as $DbUser" -ForegroundColor Green

    # --- create database if missing ------------------------------------------
    if ($Database -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { throw "Database name '$Database' must be letters, digits and _" }
    $exists = Invoke-Psql 'postgres' @('-At', '-c', "SELECT 1 FROM pg_database WHERE datname = '$Database'")
    if ("$exists".Trim() -eq '1') {
        Write-Host "Database '$Database' already exists - keeping its data."
    } else {
        $enc = Invoke-Psql 'postgres' @('-At', '-c', "SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname = 'template1'")
        if ("$enc".Trim() -eq 'UTF8') {
            Invoke-Psql 'postgres' @('-c', "CREATE DATABASE `"$Database`"") | Out-Null
        } else {
            # Myanmar text needs UTF8
            Invoke-Psql 'postgres' @('-c', "CREATE DATABASE `"$Database`" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'") | Out-Null
        }
        Write-Host "Created database '$Database' (UTF8)." -ForegroundColor Green
    }

    # --- tables, trigger, view, seed data ------------------------------------
    Invoke-Psql $Database @('-f', (Join-Path $PSScriptRoot 'postgres\01_create_database.sql')) | Out-Null
    $counts = Invoke-Psql $Database @('-At', '-F', ' | ', '-c',
        "SELECT (SELECT COUNT(*) FROM app_users), (SELECT COUNT(*) FROM product_master_skus), (SELECT COUNT(*) FROM wholesale_stores), (SELECT COUNT(*) FROM noodle_activations)")
    $c = "$counts".Trim().Split('|') | ForEach-Object { $_.Trim() }
    Write-Host "Tables ready: $($c[0]) users, $($c[1]) products, $($c[2]) wholesale stores, $($c[3]) activations." -ForegroundColor Green
}
finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:PGOPTIONS -ErrorAction SilentlyContinue
}

# --- write .env ---------------------------------------------------------------
$envFile = Join-Path $PSScriptRoot '.env'
if (Test-Path $envFile) {
    $lines = [Collections.Generic.List[string]](Get-Content $envFile -Encoding UTF8)
} else {
    $lines = [Collections.Generic.List[string]](Get-Content (Join-Path $PSScriptRoot '.env.example') -Encoding UTF8)
}
$quotedPassword = if ($password.Contains("'")) { '"' + $password.Replace('"', '\"') + '"' } else { "'" + $password + "'" }
$settings = [ordered]@{
    DATA_BACKEND      = 'postgres'
    VITE_DATA_BACKEND = 'postgres'
    DATABASE_URL      = ''
    PGHOST            = $DbHost
    PGPORT            = "$DbPort"
    PGDATABASE        = $Database
    PGUSER            = $DbUser
    PGPASSWORD        = $quotedPassword
    PGSSL             = 'false'
}
foreach ($key in $settings.Keys) {
    $line = "$key=$($settings[$key])"
    $idx = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match "^\s*#?\s*$key\s*=") { $idx = $i; break }
    }
    if ($idx -ge 0) { $lines[$idx] = $line } else { $lines.Add($line) }
}
[IO.File]::WriteAllLines($envFile, $lines, (New-Object Text.UTF8Encoding $false))
$password = $null
Write-Host "Saved connection settings to .env" -ForegroundColor Green

Write-Host ''
Write-Host 'Setup finished. Start the app with:  npm run dev   then open http://localhost:3000' -ForegroundColor Cyan
