$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Security

$WORKTREE = "D:\paperclip-pre-migration-restore\paperclip403-test-home\instances\default\nightlamp-noc342-worktree"
$SECRET_FILE = "$env:LOCALAPPDATA\hermes\nightlamp-turso\credentials.dpa"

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

Write-Host "Decrypting credentials..." -ForegroundColor Cyan
$stored = Get-Content -Path $SECRET_FILE -Raw | ConvertFrom-Json
$decryptedUrl = Decrypt-DpapiString $stored.urlEncrypted
$decryptedToken = Decrypt-DpapiString $stored.tokenEncrypted

$env:TURSO_DATABASE_URL = $decryptedUrl
$env:TURSO_AUTH_TOKEN = $decryptedToken
$env:CLERK_JWT_SECRET = 'dev-clerk-secret-key-for-testing-only-do-not-use-in-production'
$env:CLERK_JWT_ISSUER = 'https://capable-goldfish-98.clerk.accounts.dev'
$env:CLERK_JWT_AUDIENCE = 'nightlamp-dev'

Push-Location $WORKTREE

Write-Host "Running TypeScript compilation..." -ForegroundColor Cyan
npx tsc 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "TypeScript compilation failed"
    Pop-Location
    exit 1
}

Write-Host "Running customer journey E2E test..." -ForegroundColor Cyan
node scripts/customer-journey-e2e.js 2>&1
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

if ($exitCode -ne 0) {
    exit $exitCode
}
