$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Security

$WORKTREE = "D:\paperclip-pre-migration-restore\paperclip403-test-home\instances\default\nightlamp-noc342-worktree"
$SECRET_FILE = "$env:LOCALAPPDATA\hermes\nightlamp-turso\credentials.dpa"
$SCRIPT = "$WORKTREE\scripts\customer-journey-e2e.js"
$OUTPUT_FILE = "$env:TEMP\nightlamp-customer-journey.txt"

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

Write-Host "`n=== Customer Journey E2E Test ===" -ForegroundColor Cyan

Push-Location $WORKTREE

Write-Host "`n[1/3] Decrypting Turso credentials..." -ForegroundColor Cyan
$stored = Get-Content -Path $SECRET_FILE -Raw | ConvertFrom-Json
$decryptedUrl = Decrypt-DpapiString $stored.urlEncrypted
$decryptedToken = Decrypt-DpapiString $stored.tokenEncrypted

Write-Host "  Database: $decryptedUrl" -ForegroundColor Green
Write-Host "  Token: [REDACTED]" -ForegroundColor Green

$env:TURSO_DATABASE_URL = $decryptedUrl
$env:TURSO_AUTH_TOKEN = $decryptedToken
$env:CLERK_JWT_SECRET = 'dev-clerk-secret-key-for-testing-only-do-not-use-in-production'
$env:CLERK_JWT_ISSUER = 'https://capable-goldfish-98.clerk.accounts.dev'
$env:CLERK_JWT_AUDIENCE = 'nightlamp-dev'

# Recompile TypeScript
Write-Host "`n[2/3] TypeScript compilation..." -ForegroundColor Cyan
npx tsc 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "TypeScript compilation failed"
    Pop-Location
    exit 1
}
Write-Host "  TypeScript: OK" -ForegroundColor Green

# Run E2E test
Write-Host "`n[3/3] Running customer journey E2E test..." -ForegroundColor Cyan
node "$SCRIPT" > "$OUTPUT_FILE" 2>&1
$exitCode = $LASTEXITCODE

# Cleanup
$env:TURSO_DATABASE_URL = $null
$env:TURSO_AUTH_TOKEN = $null
$env:CLERK_JWT_SECRET = $null
$env:CLERK_JWT_ISSUER = $null
$env:CLERK_JWT_AUDIENCE = $null
$decryptedUrl = $null
$decryptedToken = $null

Pop-Location

Write-Host "`nExit code: $exitCode" -ForegroundColor Cyan
if (Test-Path $OUTPUT_FILE) {
    Get-Content -Path $OUTPUT_FILE
}

if ($exitCode -ne 0) {
    exit $exitCode
}
