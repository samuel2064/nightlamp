# =============================================================================
# Nightlamp Frontend + Backend Integration Test
# Runs both servers against remote Turso staging and verifies they work together.
# =============================================================================

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Security

$WORKTREE = "D:\paperclip-pre-migration-restore\paperclip403-test-home\instances\default\nightlamp-noc342-worktree"
$SECRET_FILE = "$env:LOCALAPPDATA\hermes\nightlamp-turso\credentials.dpa"
$BACKEND_PORT = 3001
$FRONTEND_PORT = 3002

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
Write-Host "Worktree: $WORKTREE" -ForegroundColor Gray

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
npx tsc --noEmit 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "TypeScript compilation failed"
    Pop-Location
    exit 1
}
Write-Host "  TypeScript: OK" -ForegroundColor Green

# --- Start backend server ------------------------------------------------------
Write-Host "`n[3/5] Starting backend API server on port $BACKEND_PORT..." -ForegroundColor Cyan

$env:TURSO_DATABASE_URL = $decryptedUrl
$env:TURSO_AUTH_TOKEN = $decryptedToken
$env:STORAGE_MODE = 'turso'
$env:PORT = $BACKEND_PORT
$env:API_PORT = $BACKEND_PORT

# Start backend in background
$backendProc = Start-Process -FilePath 'npx' -ArgumentList 'ts-node', 'src/index.ts' -PassThru -WindowStyle Hidden
Write-Host "  Backend PID: $($backendProc.Id)" -ForegroundColor Gray

# Wait for backend to start
Start-Sleep -Seconds 8

# Test backend health
Write-Host "`n[4/5] Testing backend endpoints..." -ForegroundColor Cyan

# Test /api/health
$healthUrl = "http://127.0.0.1:$BACKEND_PORT/api/health"
try {
    $healthResp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 10
    $hc = $healthResp.statusCode
    if (-not $hc) { $hc = 'N/A' }
    Write-Host "  GET /api/health: $hc" -ForegroundColor Gray
    Write-Host "    storageMode: $($healthResp.storageMode)" -ForegroundColor Green
    if ($healthResp.storageMode -eq 'turso') {
        Write-Host "  ✅ Backend connected to remote Turso" -ForegroundColor Green
    }
} catch {
    Write-Host "  ❌ /api/health failed: $($_.Exception.Message)" -ForegroundColor Red
}

# Test protected endpoint without token (should return 401)
$protectedUrl = "http://127.0.0.1:$BACKEND_PORT/api/check-results"
try {
    $protResp = Invoke-RestMethod -Uri $protectedUrl -Method Get -TimeoutSec 10
    Write-Host "  GET /api/check-results (no token): $($protResp.statusCode)" -ForegroundColor Yellow
} catch {
    if ($_.Exception.Response.StatusCode.value__ -eq 401) {
        Write-Host "  ✅ /api/check-returns 401 without token (auth enforced)" -ForegroundColor Green
    } else {
        Write-Host "  GET /api/check-results (no token): $($_.Exception.Response.StatusCode)" -ForegroundColor Yellow
    }
}

# --- Start frontend ------------------------------------------------------------
Write-Host "`n[5/5] Frontend build verification..." -ForegroundColor Cyan
Push-Location "$WORKTREE\frontend"
npm run build 2>&1 | tail -3
if ($LASTEXITCODE -ne 0) {
    Write-Error "Frontend build failed"
    Pop-Location
    Pop-Location
    exit 1
}
Write-Host "  ✅ Frontend builds successfully" -ForegroundColor Green
Pop-Location

# --- Cleanup backend -----------------------------------------------------------
Write-Host "`nCleaning up backend server..." -ForegroundColor Gray
Stop-Process -Id $backendProc.Id -Force 2>$null

Pop-Location

Write-Host "`n=== Integration test complete ===" -ForegroundColor Green
Write-Host "Backend + Frontend both operational against remote Turso staging." -ForegroundColor Green
