# =============================================================================
# Nightlamp Turso Remote Verification Runner
#
# Decrypts DPAPI-protected credentials and runs verify-turso.ts against the
# remote Turso staging database with --use-system-ca for TLS certificate
# validation using the Windows system certificate store.
#
# Credentials are injected as environment variables into the child Node.js
# process only — never written to disk, never logged, never on command line.
# =============================================================================

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Security

# --- Paths --------------------------------------------------------------------
$WORKTREE = 'D:\paperclip-pre-migration-restore\paperclip403-test-home\instances\default\nightlamp-noc342-worktree'
$SECRET_FILE = "$env:LOCALAPPDATA\hermes\nightlamp-turso\credentials.dpa"
$VERIFY_SCRIPT = "$WORKTREE\verify-turso.ts"

Write-Host "`n=== Nightlamp Turso Remote Verification ===" -ForegroundColor Cyan
Write-Host "Worktree: $WORKTREE" -ForegroundColor Gray
Write-Host "Secret store: $SECRET_FILE (DPAPI-protected)" -ForegroundColor Gray

if (-not (Test-Path $SECRET_FILE)) {
    Write-Error "Credential file not found: $SECRET_FILE"
    exit 1
}

Push-Location $WORKTREE

# --- Decrypt credentials ------------------------------------------------------
function Decrypt-DpapiString([string] $base64Encrypted) {
    $bytes = [Convert]::FromBase64String($base64Encrypted)
    $decrypted = [System.Security.Cryptography.ProtectedData]::Unprotect(
        $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    return [System.Text.Encoding]::UTF8.GetString($decrypted)
}

Write-Host "`nDecrypting credentials with Windows DPAPI..." -ForegroundColor Cyan
$stored = Get-Content -Path $SECRET_FILE -Raw | ConvertFrom-Json
$decryptedUrl = Decrypt-DpapiString $stored.urlEncrypted
$decryptedToken = Decrypt-DpapiString $stored.tokenEncrypted

# Validate URL format
if (-not $decryptedUrl.StartsWith('libsql://')) {
    Write-Error 'Invalid TURSO_DATABASE_URL: must use libsql:// protocol.'
    Pop-Location
    exit 1
}

Write-Host "  Database URL: $decryptedUrl" -ForegroundColor Green
Write-Host "  Auth token: [REDACTED]" -ForegroundColor Green

# --- Run verification with --use-system-ca ------------------------------------
Write-Host "`nRunning verify-turso.ts with Node.js --use-system-ca..." -ForegroundColor Cyan

$exitCode = $null

try {
    # Inject credentials into child process environment only
    $env:TURSO_DATABASE_URL = $decryptedUrl
    $env:TURSO_AUTH_TOKEN = $decryptedToken

    # --use-system-ca: use Windows system certificate store for TLS validation
    # This resolves UNABLE_TO_GET_ISSUER_CERT_LOCALLY without disabling verification
    $env:TS_NODE_TRANSPILE_ONLY = '1'
    node --use-system-ca --require ts-node/register "$VERIFY_SCRIPT" 2>&1
    $exitCode = $LASTEXITCODE
}
finally {
    # Guaranteed cleanup of credential environment variables
    $env:TURSO_DATABASE_URL = $null
    $env:TURSO_AUTH_TOKEN = $null
    $env:TS_NODE_TRANSPILE_ONLY = $null

    # Clear plaintext references
    $decryptedUrl = $null
    $decryptedToken = $null

    # Return to original directory
    Pop-Location
}

if ($exitCode -ne 0) {
    Write-Error "Verification exited with code $exitCode."
    exit $exitCode
}

Write-Host "`n=== Remote verification complete ===" -ForegroundColor Green
