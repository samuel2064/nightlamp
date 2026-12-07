$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Security

$WORKTREE = "D:\paperclip-pre-migration-restore\paperclip403-test-home\instances\default\nightlamp-noc342-worktree"
$SECRET_FILE = "$env:LOCALAPPDATA\hermes\nightlamp-turso\credentials.dpa"
$SCRIPT = "$WORKTREE\scripts\integration-test.js"

if (-not (Test-Path $SECRET_FILE)) {
    Write-Error "Credential file not found: $SECRET_FILE"
    exit 1
}

function Decrypt-DpapiString([string] $base64Encrypted) {
    $bytes = [Convert]::FromBase64String($base64Encrypted)
    $decrypted = [System.Security.Cryptography.ProtectedData]::Unprotect(
        $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    return [System.Text.Encoding]::UTF8.GetString($decrypted)
}

Write-Host "`n=== Nightlamp Frontend + Backend Integration Test ===" -ForegroundColor Cyan

Push-Location $WORKTREE

# --- Decrypt credentials -------------------------------------------------------
Write-Host "`n[1/5] Decrypting Turso credentials..." -ForegroundColor Cyan
$stored = Get-Content -Path $SECRET_FILE -Raw | ConvertFrom-Json
$decryptedUrl = Decrypt-DpapiString $stored.urlEncrypted
$decryptedToken = Decrypt-DpapiString $stored.tokenEncrypted

Write-Host "  Database: $decryptedUrl" -ForegroundColor Green
Write-Host "  Token: [REDACTED]" -ForegroundColor Green

# --- TypeScript compile --------------------------------------------------------
Write-Host "`n[2/5] TypeScript compilation..." -ForegroundColor Cyan
npx tsc 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "TypeScript compilation failed"
    Pop-Location
    exit 1
}
Write-Host "  TypeScript: OK" -ForegroundColor Green

# --- Run integration test ------------------------------------------------------
Write-Host "`n[3/5] Running integration test..." -ForegroundColor Cyan

$env:TURSO_DATABASE_URL = $decryptedUrl
$env:TURSO_AUTH_TOKEN = $decryptedToken
$env:STORAGE_MODE = 'turso'

node "$SCRIPT" 2>&1
$exitCode = $LASTEXITCODE

# --- Cleanup -------------------------------------------------------------------
$env:TURSO_DATABASE_URL = $null
$env:TURSO_AUTH_TOKEN = $null
$env:STORAGE_MODE = $null
$decryptedUrl = $null
$decryptedToken = $null

Pop-Location

if ($exitCode -ne 0) {
    Write-Error "Integration test failed with exit code $exitCode"
    exit $exitCode
}

Write-Host "`n=== Integration test complete ===" -ForegroundColor Green
