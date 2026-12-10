# Nightlamp Production Turso Transition Plan

## Current State

**Storage backend:** Local SQLite (`DB_PATH=./data/nightlamp.db`)
- Data stored in `./data/nightlamp.db` inside the container
- **No persistent disk** — every deploy or restart wipes all data
- All users, teams, monitors, failure events, billing records lost on restart

**Target state:** Turso remote database (`libsql://nightlamp-staging-siumsamuel4.aws-us-west-2.turso.io`)
- Already exists — **reuse this database, do not create another staging database**
- Data persists across deploys and restarts
- Zero-cost Turso free tier
- Already verified against remote database (concurrency + rollback tested)

## Code Changes Already Committed

**Commit `1d2023d`** on `feat/nightlamp-onboarding-completion` (pushed to GitHub)

| File | Change |
|------|--------|
| `src/db/turso-adapter.ts` | `exec()` returns `[{columns, values}]` matching sql.js interface |
| `src/teams/onboarding-api.ts` | Atomic `completed_at IS NULL` guard, `INSERT OR IGNORE` memberships, all async calls awaited |

**Verification results (against remote Turso):**
- 10 concurrent onboarding completions → 1 success, 9 failures, exactly 1 team + 1 membership (atomicity confirmed)
- Duplicate key batch rejected, state preserved at 30 teams (rollback confirmed)
- Full test suite: 1050 backend + 95 frontend pass, TypeScript clean

## Production Turso Transition Plan

### Phase 1: Verification Against Existing Staging Database (no production changes)

1. **Configure local `.env` to use existing Turso staging database** (engineer action, never committed)
   - Database: `libsql://nightlamp-staging-siumsamuel4.aws-us-west-2.turso.io` (already exists — do not create another)
   - Token: from existing DPAPI-protected credential store (`$env:LOCALAPPDATA/hermes/nightlamp-turso/credentials.dpa`)
   - File: `src/.env` in the Nightlamp worktree
   ```
   STORAGE_MODE=turso
   TURSO_DATABASE_URL=libsql://nightlamp-staging-siumsamuel4.aws-us-west-2.turso.io
   TURSO_AUTH_TOKEN=<from-DPAPI-store>
   ```

2. **Run verify-turso.ts against existing staging database** — 14 test sections covering:
   - Remote Turso connection established
   - API server startup + `/api/health` returns `storageMode: turso`
   - Authenticated endpoints return 401 without Clerk token
   - SQLite/libSQL compatibility (version, parameterized queries, batch)
   - All 24 core tables present
   - Migration ledger (008-tenant-isolation recorded)
   - Tenant isolation columns (team_id)
   - Authenticated user + team creation (simulated dashboard)
   - Customer onboarding + subscription activation
   - Monitor creation + execution
   - Incident detection + acknowledgment
   - Alert delivery
   - Tenant isolation (cross-team reads blocked)
   - Transaction rollback (duplicate key rejected, state preserved)
   - Acknowledged-write durability (read-back confirms)
   - Restart persistence (data survives connection close/reopen)
   - Backup and restoration (turso CLI export/import)
   - Billing functionality (isolated test fixtures)

3. **Keep synthetic staging data isolated from production** — all verify-turso.ts test fixtures use unique IDs (`user-test-${Date.now()}`, `team-test-${Date.now()}`, etc.) and are written to the staging Turso database only, never to production

4. **Verify existing production data through authorized authenticated access** — once user signs in via Clerk at `https://nightlamp-frontend.onrender.com/sign-in`, verify before any migration decision:
   - Existing teams, workspaces, memberships
   - Existing monitors and failure events
   - Existing billing records
   - Data integrity


### Phase 3: Production Cutover (owner approval required)

**Data migration decision — do not assume production SQLite is empty:**

| Step | Action | Owner |
|------|--------|-------|
| 1 | Verify existing production data through authenticated Clerk access | User + Engineer |
| 2 | If data exists: export production SQLite before wipe (`sqlite3 nightlamp.db .dump`) | Engineer |
| 3 | If data exists: import to Turso production database (`turso db import`) | Engineer |
| 4 | If no data: proceed with fresh Turso database | Engineer |

**Option A: Fresh production Turso database (if production data is empty or non-critical)**
- Deploy to Render with `STORAGE_MODE=turso`
- New users start fresh on Turso
- Risk: Loss of any data that existed in production SQLite before last restart

**Option B: Migrate existing SQLite data to Turso (if production data exists)**
- Export from local SQLite: `sqlite3 nightlamp.db .dump > migration.sql`
- Import to Turso production database: `turso db import nightlamp-production < migration.sql`
- Risk: Schema differences between SQLite and libSQL may require manual adjustment

**Rollback procedure (both options):**
1. Revert `STORAGE_MODE` env var (or remove it)
2. Code falls back to local SQLite (`DB_PATH=./data/nightlamp.db`)
3. Redeploy previous commit
4. If data was migrated to Turso, keep Turso database as backup until production SQLite is confirmed stable

**Data-loss implications:**
- Production SQLite has no persistent disk — every deploy/restart wipes all data
- Any data written to production SQLite since last deploy is already lost
- Migration to Turso prevents future data loss but cannot recover data already wiped
- Verify existing data through authenticated access BEFORE deciding migration option

**Production deployment authorization:**
- Owner must approve deployment of commit `1d2023d` to `nightlamp-backend` on Render
- No paid services required — Turso free tier + Render free tier

### Security Rules (Mandatory)

1. Never include `TURSO_AUTH_TOKEN` in GitHub issues, comments, PRs, or commits
2. Never log `TURSO_AUTH_TOKEN` to stdout/stderr
3. Never commit `.env` or any file containing the token to git
4. Use `render env set` or shell exports, never `echo` the token
5. Rotate the token if accidentally exposed

### Cost

$0/month — Turso free tier + Render free tier. No new paid services.
