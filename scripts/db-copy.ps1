<#
Copies one PostgreSQL database into another, empty one: tables, indexes, data and Prisma's migration history.
Reads DATABASE_URL from two .env files and never prints a password.

  npm run db:copy -- -SourceEnv "..\commerce-platform\.env"

-TargetEnv defaults to the .env of this project. A target database that does not exist yet is created (the target
user needs permission to create databases, as Aiven's avnadmin has). The script stops without changing anything if
the target already has tables, and loads the data in one transaction, so a failed copy leaves the target empty.
At the end it counts the rows of every table on both sides.
Needs the PostgreSQL client tools (psql, pg_dump) of the same or a newer major version than the source server.
#>
param(
  [Parameter(Mandatory = $true)][string]$SourceEnv,
  [string]$TargetEnv = "",
  [string]$MaintenanceDb = "",
  [string]$PgBin = ""
)
$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 leaves $PSScriptRoot empty in param() defaults, so the default is set here.
if (-not $TargetEnv) { $TargetEnv = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "..\.env" }

function Read-DatabaseUrl([string]$envFile) {
  if (-not (Test-Path $envFile)) { throw "File not found: $envFile" }
  $line = Get-Content $envFile | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' } | Select-Object -First 1
  if (-not $line) { throw "No DATABASE_URL in $envFile" }
  $value = ($line -replace '^\s*DATABASE_URL\s*=\s*', '').Trim().Trim('"').Trim("'")
  if ($value -match 'AIVEN_PASSWORD_YAHAN|PASSWORD_HERE') { throw "DATABASE_URL in $envFile still has the password placeholder" }
  $u = [Uri]$value
  $info = $u.UserInfo.Split(':', 2)
  $sslMode = "prefer"
  foreach ($pair in $u.Query.TrimStart('?').Split('&')) {
    $kv = $pair.Split('=', 2)
    if ($kv[0] -eq 'sslmode' -and $kv.Count -gt 1) { $sslMode = [Uri]::UnescapeDataString($kv[1]) }
  }
  $port = 5432
  if ($u.Port -gt 0) { $port = $u.Port }
  $password = ""
  if ($info.Count -gt 1) { $password = [Uri]::UnescapeDataString($info[1]) }
  [pscustomobject]@{
    Host     = $u.Host
    Port     = $port
    User     = [Uri]::UnescapeDataString($info[0])
    Password = $password
    Database = [Uri]::UnescapeDataString($u.AbsolutePath.TrimStart('/'))
    SslMode  = $sslMode
  }
}

# Runs a PostgreSQL client program with the connection in PG* environment variables (not on the command line).
function Invoke-Pg($db, [string]$exe, [string[]]$arguments, [string]$database, [string]$stdin) {
  if (-not $database) { $database = $db.Database }
  $env:PGHOST = $db.Host; $env:PGPORT = "$($db.Port)"; $env:PGUSER = $db.User; $env:PGPASSWORD = $db.Password
  $env:PGDATABASE = $database; $env:PGSSLMODE = $db.SslMode; $env:PGCONNECT_TIMEOUT = "30"
  $env:PGOPTIONS = "-c client_min_messages=warning"
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    if ($stdin) { $out = $stdin | & $exe @arguments } else { $out = & $exe @arguments }
    if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($exe)) failed with exit code $LASTEXITCODE" }
    $out
  } finally {
    $ErrorActionPreference = $previous
    foreach ($n in "PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE", "PGCONNECT_TIMEOUT", "PGOPTIONS") {
      Remove-Item "Env:$n" -ErrorAction SilentlyContinue
    }
  }
}

function Get-RowCounts($db) {
  $sql = "select table_name || '|' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1;"
  $counts = [ordered]@{}
  foreach ($l in (Invoke-Pg $db $script:psql @('-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1') -stdin $sql)) {
    if ($l -match '^(.+)\|(\d+)$') { $counts[$Matches[1]] = [long]$Matches[2] }
  }
  $counts
}

if (-not $PgBin) {
  $PgBin = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\psql.exe" -ErrorAction SilentlyContinue |
    Sort-Object { [int]($_.Directory.Parent.Name -replace '\D', '') } -Descending |
    Select-Object -First 1 | ForEach-Object { $_.DirectoryName }
}
if (-not $PgBin) { throw "psql.exe not found: install PostgreSQL client tools or pass -PgBin" }
$script:psql = Join-Path $PgBin "psql.exe"
$pgDump = Join-Path $PgBin "pg_dump.exe"

$src = Read-DatabaseUrl $SourceEnv
$dst = Read-DatabaseUrl $TargetEnv
if ($src.Host -eq $dst.Host -and $src.Port -eq $dst.Port -and $src.Database -eq $dst.Database) {
  throw "Source and target are the same database"
}
if (-not $MaintenanceDb) {
  $MaintenanceDb = "postgres"
  if ($dst.Host -like "*.aivencloud.com") { $MaintenanceDb = "defaultdb" }
}
Write-Host "Source: $($src.User)@$($src.Host):$($src.Port)/$($src.Database)"
Write-Host "Target: $($dst.User)@$($dst.Host):$($dst.Port)/$($dst.Database) (sslmode=$($dst.SslMode))"

# 1. Target database: create it when missing, refuse when it already has tables.
$version = [int](Invoke-Pg $dst $psql @('-X', '-A', '-t', '-q', '-c', 'show server_version_num') $MaintenanceDb)
Write-Host "Target server: PostgreSQL $([math]::Floor($version / 10000))"
$dbName = $dst.Database.Replace("'", "''")
$exists = Invoke-Pg $dst $psql @('-X', '-A', '-t', '-q', '-c', "select 1 from pg_database where datname = '$dbName'") $MaintenanceDb
if (-not $exists) {
  Invoke-Pg $dst $psql @('-X', '-q', '-v', 'ON_ERROR_STOP=1') $MaintenanceDb ('CREATE DATABASE "' + $dst.Database.Replace('"', '""') + '";') | Out-Null
  Write-Host "Created database $($dst.Database)"
}
$tables = [int](Invoke-Pg $dst $psql @('-X', '-A', '-t', '-q', '-c', "select count(*) from information_schema.tables where table_schema = 'public'"))
if ($tables -gt 0) { throw "Target database already has $tables tables: nothing was copied. Use an empty database." }

# 2. Dump the source and load it into the target in one transaction.
$dump = Join-Path $env:TEMP ("db-copy-" + [guid]::NewGuid().ToString("N") + ".sql")
try {
  Invoke-Pg $src $pgDump @('--no-owner', '--no-acl', '--no-comments', '--format=plain', '--encoding=UTF8', "--file=$dump") | Out-Null
  if ($version -lt 170000) {
    # pg_dump 17+ writes this setting; older servers reject it. It only affects the restore session.
    $lines = [IO.File]::ReadAllLines($dump) | Where-Object { $_ -notmatch '^SET transaction_timeout' }
    [IO.File]::WriteAllLines($dump, [string[]]$lines, (New-Object Text.UTF8Encoding($false)))
  }
  Invoke-Pg $dst $psql @('-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', "--file=$dump") | Out-Null
} finally {
  Remove-Item $dump -ErrorAction SilentlyContinue
}

# 3. Compare row counts.
$before = Get-RowCounts $src
$after = Get-RowCounts $dst
$bad = 0
$rows = foreach ($t in $before.Keys) {
  $ok = $after.Contains($t) -and $after[$t] -eq $before[$t]
  if (-not $ok) { $bad++ }
  $target = $null
  if ($after.Contains($t)) { $target = $after[$t] }
  [pscustomobject]@{ Table = $t; Source = $before[$t]; Target = $target; Match = $ok }
}
$rows | Format-Table -AutoSize | Out-String | Write-Host
if ($bad -gt 0) { throw "$bad tables do not match" }
Write-Host "Copied $($before.Count) tables, $(($before.Values | Measure-Object -Sum).Sum) rows. All counts match."
