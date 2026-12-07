$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Security

$WORKTREE = "D:\paperclip-pre-migration-restore\paperclip403-test-home\instances\default\nightlamp-noc342-worktree"
$SECRET_FILE = "$env:LOCALAPPDATA\hermes\nightlamp-turso\credentials.dpa"
$SCRIPT = "$WORKTREE\scripts\turso-backup-restore.mjs"
$OUTPUT_FILE = "$env:TEMP\nightlamp-backup-verify.txt"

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

Push-Location $WORKTREE

try {
    node "$SCRIPT" verify > "$OUTPUT_FILE" 2>&1
    $exitCode = $LASTEXITCODE
} finally {
    $env:TURSO_DATABASE_URL = $null
    $env:TURSO_AUTH_TOKEN = $null
    $decryptedUrl = $null
    $decryptedToken = $null
    Pop-Location
}

Write-Host "Exit code: $exitCode" -ForegroundColor Cyan
if (Test-Path $OUTPUT_FILE) {
    Get-Content -Path $OUTPUT_FILE
}

if ($exitCode -ne 0) {
    exit $exitCode
}
