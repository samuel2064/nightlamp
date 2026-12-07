# =============================================================================
# Nightlamp Turso Zero-Cost Setup - Windows PowerShell
#
# Securely configures TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for an isolated
# Nightlamp test environment on your local ASUS computer.
#
# Credentials are protected with Windows DPAPI (Data Protection API) under your
# current Windows account. Only your user account can decrypt them. No plaintext
# tokens are written to .env, secrets.json, GitHub, or any log.
#
# Usage:
#   Right-click this file -> "Run with PowerShell"
#   Or: powershell -ExecutionPolicy Bypass -File "D:\...\setup-turso.ps1"
# =============================================================================

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# --- Load required .NET assembly for DPAPI (PowerShell 5.1 compatibility) -----
Add-Type -AssemblyName System.Security

# --- Paths --------------------------------------------------------------------
$WORKTREE = 'D:\paperclip-pre-migration-restore\paperclip403-test-home\instances\default\worktrees\nightlamp-noc342-oracle'
$SECRET_DIR = "$env:LOCALAPPDATA\hermes\nightlamp-turso"
$SECRET_FILE = "$SECRET_DIR\credentials.dpa"
$VERIFY_SCRIPT = "$WORKTREE\verify-turso.ts"

Write-Host "`n=== Nightlamp Turso Zero-Cost Setup ===" -ForegroundColor Cyan
Write-Host "Worktree: $WORKTREE" -ForegroundColor Gray
Write-Host "Branch:   feat/noc-turso-zero-cost-storage" -ForegroundColor Gray
Write-Host "Secret store: $SECRET_FILE (DPAPI-protected)" -ForegroundColor Gray

# --- Step 1: Verify worktree, branch, and commit ------------------------------
Write-Host "`n[1/8] Verifying worktree, branch, and commit..." -ForegroundColor Cyan

if (-not (Test-Path $WORKTREE)) {
    Write-Error "Worktree not found: $WORKTREE"
    exit 1
}

Push-Location $WORKTREE

$currentBranch = git branch --show-current 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to read git branch. Is this a git repository?"
    Pop-Location
    exit 1
}

if ($currentBranch -ne 'feat/noc-turso-zero-cost-storage') {
    Write-Error "Wrong branch: '$currentBranch'. Expected 'feat/noc-turso-zero-cost-storage'."
    Pop-Location
    exit 1
}
Write-Host "  Branch: $currentBranch" -ForegroundColor Green

# Validate that the Turso adapter commit (f6f4478) is an ancestor of HEAD.
# This is not self-referencing: f6f4478 is the acknowledged Turso adapter
# commit, not the commit of this setup script itself.
$mergeBase = git merge-base --is-ancestor f6f4478 HEAD 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "Commit f6f4478 (Turso adapter) is not an ancestor of HEAD. Aborting."
    Pop-Location
    exit 1
}
Write-Host "  Commit f6f4478 is an ancestor of HEAD" -ForegroundColor Green

# Check for unreviewed working-tree changes before proceeding
$status = git status --short 2>&1
if ($status) {
    Write-Error "Unreviewed working-tree changes detected. Aborting."
    $status
    Pop-Location
    exit 1
}
Write-Host "  Working tree clean" -ForegroundColor Green

# --- Step 2: Install locked dependencies (before credentials) -----------------
Write-Host "`n[2/8] Installing locked dependencies..." -ForegroundColor Cyan
npm ci 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error 'npm ci failed.'
    Pop-Location
    exit 1
}
Write-Host '  Locked dependencies installed' -ForegroundColor Green

# --- Step 3: TypeScript compilation (before credentials) ----------------------
Write-Host "`n[3/8] Verifying TypeScript compilation..." -ForegroundColor Cyan
npx tsc --noEmit 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error 'TypeScript compilation failed.'
    Pop-Location
    exit 1
}
Write-Host '  TypeScript compilation: OK' -ForegroundColor Green

# --- Step 4: Filesystem permission setup (BEFORE credentials) -----------------
Write-Host "`n[4/8] Configuring filesystem permissions (no admin required)..." -ForegroundColor Cyan

if (-not (Test-Path $SECRET_DIR)) {
    New-Item -ItemType Directory -Path $SECRET_DIR -Force | Out-Null
}

# Restrict directory to current user only using icacls (no SeSecurityPrivilege)
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
Write-Host "  Restricting directory access to: $currentUser" -ForegroundColor Gray

# Correct icacls syntax: entire grant string is inside the quotes
& icacls.exe "$SECRET_DIR" /inheritance:r /grant:r "${currentUser}:(OI)(CI)F" 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to restrict directory permissions on $SECRET_DIR"
    Pop-Location
    exit 1
}

# Verify permissions using a dummy file BEFORE any credentials are written
$dummyFile = "$SECRET_DIR\.permission-test"
$null = New-Item -ItemType File -Path $dummyFile -Force | Out-Null
$dummyContent = 'permission-test-' + [Guid]::NewGuid().ToString()
$null = Set-Content -Path $dummyFile -Value $dummyContent
$readBack = Get-Content -Path $dummyFile
if ($readBack -ne $dummyContent) {
    Write-Error "Permission verification failed: cannot read back dummy file content"
    Remove-Item -Path $dummyFile -Force | Out-Null
    Pop-Location
    exit 1
}
Remove-Item -Path $dummyFile -Force | Out-Null
Write-Host "  Dummy file permission test: PASS" -ForegroundColor Green
Write-Host "  Directory restricted to current user only (no inheritance)" -ForegroundColor Green

# --- Step 5: DPAPI encryption/decryption round-trip test ----------------------
Write-Host "`n[5/8] Running DPAPI encryption/decryption round-trip test..." -ForegroundColor Cyan

function Encrypt-DpapiString([string] $plainText) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($plainText)
    $encrypted = [System.Security.Cryptography.ProtectedData]::Protect(
        $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    return [Convert]::ToBase64String($encrypted)
}

function Decrypt-DpapiString([string] $base64Encrypted) {
    $bytes = [Convert]::FromBase64String($base64Encrypted)
    $decrypted = [System.Security.Cryptography.ProtectedData]::Unprotect(
        $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    return [System.Text.Encoding]::UTF8.GetString($decrypted)
}

$dummyPlaintext = 'dpapi-round-trip-test-dummy-' + [Guid]::NewGuid().ToString()
$dummyEncrypted = Encrypt-DpapiString $dummyPlaintext
$dummyDecrypted = Decrypt-DpapiString $dummyEncrypted

if ($dummyPlaintext -ne $dummyDecrypted) {
    Write-Error 'DPAPI round-trip test failed: decrypted dummy data does not match original.'
    Pop-Location
    exit 1
}
Write-Host '  DPAPI round-trip test: PASS' -ForegroundColor Green
Write-Host '  DPAPI CurrentUser scope: functional' -ForegroundColor Green

# --- Step 6: Prompt for credentials -------------------------------------------
Write-Host "`n[6/8] Enter Turso staging database credentials:" -ForegroundColor Cyan

$tursoUrl = Read-Host -Prompt 'TURSO_DATABASE_URL (e.g. libsql://nightlamp-staging-<org>.turso.io)'

if ([string]::IsNullOrWhiteSpace($tursoUrl)) {
    Write-Error 'TURSO_DATABASE_URL cannot be empty.'
    Pop-Location
    exit 1
}

# Validate URL: must use libsql:// protocol and reference a Turso database
if (-not $tursoUrl.StartsWith('libsql://')) {
    Write-Error 'TURSO_DATABASE_URL must use the libsql:// protocol.'
    Pop-Location
    exit 1
}

if (-not ($tursoUrl.Contains('turso.io') -or $tursoUrl.Contains('turso.dev'))) {
    Write-Error 'TURSO_DATABASE_URL must reference a Turso database (turso.io or turso.dev).'
    Pop-Location
    exit 1
}

Write-Host 'TURSO_AUTH_TOKEN input is hidden (no characters will appear on screen).' -ForegroundColor Gray
$secureToken = Read-Host -AsSecureString -Prompt 'TURSO_AUTH_TOKEN'

# --- Step 7: Convert SecureString once, encrypt with DPAPI, store -------------
Write-Host "`n[7/8] Encrypting credentials with Windows DPAPI..." -ForegroundColor Cyan

# Convert SecureString to plaintext exactly once via a pinned BSTR pointer
$bstrPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $tursoToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstrPtr)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrPtr)
}

if ([string]::IsNullOrWhiteSpace($tursoToken)) {
    Write-Error 'TURSO_AUTH_TOKEN cannot be empty.'
    Pop-Location
    exit 1
}

$encryptedUrl = Encrypt-DpapiString $tursoUrl
$encryptedToken = Encrypt-DpapiString $tursoToken

$credentialPayload = @{
    createdAt      = (Get-Date).ToString('o')
    createdBy      = $currentUser
    urlEncrypted   = $encryptedUrl
    tokenEncrypted = $encryptedToken
} | ConvertTo-Json -Depth 3

# Write encrypted payload (plaintext token never touches disk)
$credentialPayload | Out-File -FilePath $SECRET_FILE -Encoding utf8

# Restrict the file to current user only using icacls
& icacls.exe "$SECRET_FILE" /inheritance:r /grant:r "${currentUser}:F" 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to restrict file permissions on $SECRET_FILE"
    # Remove the file to prevent any plaintext exposure
    if (Test-Path $SECRET_FILE) {
        Remove-Item -Path $SECRET_FILE -Force | Out-Null
    }
    Pop-Location
    exit 1
}
Write-Host "  Credentials encrypted and stored at: $SECRET_FILE" -ForegroundColor Green
Write-Host "     DPAPI scope: CurrentUser (only your Windows account can decrypt)" -ForegroundColor Green
Write-Host "     File permissions: current user only (no inheritance)" -ForegroundColor Green

# --- Step 8: Decrypt and run verification -------------------------------------
Write-Host "`n[8/8] Decrypting credentials and running verification..." -ForegroundColor Cyan

$stored = Get-Content -Path $SECRET_FILE -Raw | ConvertFrom-Json
$decryptedUrl = Decrypt-DpapiString $stored.urlEncrypted
$decryptedToken = Decrypt-DpapiString $stored.tokenEncrypted

$exitCode = $null

try {
    # Enforce Turso storage mode for the isolated verification process
    $env:STORAGE_MODE = 'turso'

    # Inject credentials into child process environment only (not command-line args)
    $env:TURSO_DATABASE_URL = $decryptedUrl
    $env:TURSO_AUTH_TOKEN = $decryptedToken

    Write-Host "  Running verify-turso.ts against your staging database..." -ForegroundColor Gray

    npx --no-install ts-node --transpile-only "$VERIFY_SCRIPT" 2>&1
    $exitCode = $LASTEXITCODE
}
finally {
    # Guaranteed cleanup of credential environment variables
    $env:STORAGE_MODE = $null
    $env:TURSO_DATABASE_URL = $null
    $env:TURSO_AUTH_TOKEN = $null

    # Clear plaintext references
    $decryptedUrl = $null
    $decryptedToken = $null

    # Return to original directory
    Pop-Location
}

if ($exitCode -ne 0) {
    Write-Error "Verification script exited with code $exitCode."
    exit $exitCode
}

Write-Host "`n=== Setup and verification complete ===" -ForegroundColor Green
Write-Host "Credentials remain encrypted at: $SECRET_FILE" -ForegroundColor Green
Write-Host "No plaintext tokens were written to .env, logs, GitHub, or any chat." -ForegroundColor Gray
