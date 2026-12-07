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
$env:STORAGE_MODE = 'turso'
$env:PORT = '3001'
$env:API_PORT = '3001'

Push-Location $WORKTREE

Write-Host "Starting backend server..." -ForegroundColor Cyan
$backendProc = Start-Process -FilePath 'cmd' -ArgumentList '/c', 'npx', 'ts-node', 'src/index.ts' -PassThru -WindowStyle Hidden -RedirectStandardOutput "$env:TEMP\backend-out.log" -RedirectStandardError "$env:TEMP\backend-err.log"
Write-Host "Backend PID: $($backendProc.Id)" -ForegroundColor Gray

# Wait up to 30 seconds for backend to be ready
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:3001/api/health" -Method Get -TimeoutSec 3
        if ($resp) {
            $ready = $true
            Write-Host "Backend ready after $($i+1)s" -ForegroundColor Green
            Write-Host "Response: $($resp | ConvertTo-Json -Depth 3)" -ForegroundColor Gray
            break
        }
    } catch {
        # Still starting, continue waiting
    }
}

if (-not $ready) {
    Write-Error "Backend did not become ready in 30s"
    Write-Host "=== STDOUT ===" -ForegroundColor Yellow
    Get-Content "$env:TEMP\backend-out.log" -Tail 20
    Write-Host "=== STDERR ===" -ForegroundColor Yellow
    Get-Content "$env:TEMP\backend-err.log" -Tail 20
    Stop-Process -Id $backendProc.Id -Force 2>$null
    Pop-Location
    exit 1
}

# Test protected endpoint
Write-Host "`nTesting protected endpoint (no token)..." -ForegroundColor Cyan
try {
    Invoke-RestMethod -Uri "http://127.0.0.1:3001/api/check-results" -Method Get -TimeoutSec 5
} catch {
    if ($_.Exception.Response.StatusCode.value__ -eq 401) {
        Write-Host "  ✅ Returns 401 without token" -ForegroundColor Green
    } else {
        Write-Host "  Status: $($_.Exception.Response.StatusCode)" -ForegroundColor Yellow
    }
}

# Stop backend
Write-Host "`nStopping backend..." -ForegroundColor Gray
Stop-Process -Id $backendProc.Id -Force 2>$null

Pop-Location
Write-Host "`nBackend test complete." -ForegroundColor Green
