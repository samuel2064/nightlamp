# Nightlamp Staging Deployment Configuration

## Architecture (Zero-Cost, $0/month)

| Component | Provider | Plan | Region | Notes |
|---|---|---|---|---|
| Frontend | Render Web Service | Free | Oregon | Next.js 16, builds from GitHub |
| Backend | Render Web Service | Free | Oregon | Node.js, `STORAGE_MODE=turso` |
| Database | Turso Cloud | Free | AWS us-west-2 | Existing `nightlamp-staging` database |

## Render Backend Service Settings

**Service type:** Web Service  
**Runtime:** Node  
**Plan:** Free  
**Region:** Oregon (us-west-1)  
**Build command:** `npm ci && npm run build`  
**Start command:** `node dist/index.js`  
**Health check path:** `/api/health`  
**Auto deploy:** false (deploy pinned commit explicitly via `scripts/render-deploy.mjs`)

### Environment Variables (set via Render Dashboard, never in code)

| Key | Value | Sync | Source |
|---|---|---|---|
| `STORAGE_MODE` | `turso` | Yes | Fixed |
| `TURSO_DATABASE_URL` | `libsql://nightlamp-staging-siumsamuel4.aws-us-west-2.turso.io` | No | Existing DPAPI-protected credential |
| `TURSO_AUTH_TOKEN` | (348-char token, existing) | No | Existing DPAPI-protected credential |
| `CLERK_SECRET_KEY` | (existing Clerk key) | No | Existing |
| `CLERK_JWT_ISSUER` | (existing Clerk issuer) | No | Existing |
| `CLERK_JWT_AUDIENCE` | (existing Clerk audience) | No | Existing |
| `API_PORT` | `3001` | Yes | Fixed |

**Do not set:** `DATABASE_URL` (production must fail safely without PostgreSQL)

### Environment Variables NOT to Set

- `DATABASE_URL` — not configured; backend falls back to Turso only
- `RENDER_API_KEY` — not a runtime variable; used only by deploy script

## Render Frontend Service Settings

**Service type:** Web Service  
**Runtime:** Node  
**Plan:** Free  
**Region:** Oregon (us-west-1)  
**Root directory:** `frontend`  
**Build command:** `npm ci && npm run build`  
**Start command:** `npm start`  
**Health check path:** `/`  
**Auto deploy:** false

### Environment Variables

| Key | Value | Sync | Source |
|---|---|---|---|
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | (existing) | No | Existing |
| `CLERK_SECRET_KEY` | (existing) | No | Existing |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` | `/sign-in` | Yes | Fixed |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | `/sign-up` | Yes | Fixed |
| `NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL` | `/dashboard` | Yes | Fixed |
| `NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL` | `/dashboard` | Yes | Fixed |
| `NEXT_PUBLIC_BACKEND_URL` | `https://nightlamp-api-staging.onrender.com` | Yes | Fixed |

## Free-Tier Capacity Verification

**Render Free limits (verified):**
- Web services: 750 hours/month per **workspace** (shared across all services in the workspace)
- Two Nightlamp services (frontend + backend) share the same workspace's 750 hours
- Each service sleeps after 15 min idle (~1 min wake time)
- No credit card required for free tier
- 100 GB bandwidth/month per workspace (more than sufficient for beta with 5-10 testers)

**Impact on other companies:**
- Each Render workspace gets its own 750-hour/month allocation
- Nightlamp staging uses one workspace; other companies (Flyby, etc.) use separate workspaces
- No cross-workspace hour sharing — Nightlamp's usage does not reduce other companies' allotments

**Turso Free limits (verified):**
- 5 GB storage (current: ~132 rows across 49 tables, negligible)
- 500M row reads/month
- 10M row writes/month
- 100 databases max per organization (1 used)
- No SLA — suitable for beta, not production commitments

**No unexpected charges:** All services on free plans, no paid add-ons, no credit card on file required.

## Deploy Procedure (CLI)

```bash
# 1. Push release candidate to GitHub (already done)
git push origin feat/next16-upgrade

# 2. Trigger Render backend deploy for pinned commit
RENDER_API_KEY=<from-owner> node scripts/render-deploy.mjs \
  --service-id <nightlamp-backend-service-id> \
  --commit b66a7e9

# 3. Trigger Render frontend deploy
RENDER_API_KEY=<from-owner> node scripts/render-deploy.mjs \
  --service-id <nightlamp-frontend-service-id> \
  --commit b66a7e9

# 4. Verify /api/health on both services
curl https://nightlamp-api-staging.onrender.com/api/health
```

## Deploy Procedure (Render Dashboard — Simpler Alternative)

1. Log in to Render Dashboard at https://dashboard.render.com
2. Click "New +" → "Web Service"
3. Connect GitHub repo: `https://github.com/samuel2064/nightlamp.git`
4. Select branch: `feat/next16-upgrade`
5. Backend service:
   - Name: `nightlamp-api-staging`
   - Root Dir: (repo root)
   - Build: `npm ci && npm run build`
   - Start: `node dist/index.js`
   - Plan: Free
   - Add env vars from table above
6. Frontend service:
   - Name: `nightlamp-frontend-staging`
   - Root Dir: `frontend`
   - Build: `npm ci && npm run build`
   - Start: `npm start`
   - Plan: Free
   - Add env vars from table above
7. Wait for both deploys to reach "Live"
8. Visit `https://nightlamp-frontend-staging.onrender.com`

## Secure Render API Key Configuration (No Credentials in Chat)

**Never paste credentials into chat.** The Render API key must be provided by the owner through one of these channels:

1. **Render Dashboard**: Owner copies the API key from Account Settings → API Keys and pastes it directly into the Render deploy script's environment (not into chat).
2. **Local environment file**: Owner creates `.env` in the project root with `RENDER_API_KEY=<key>` — the file is gitignored and never committed.
3. **Deploy-time input**: Owner runs `scripts/render-deploy.mjs` locally with `RENDER_API_KEY` set in their shell, never shared in conversation.

The deploy script redacts the API key from all output (see `redact()` function in `scripts/render-deploy.mjs`).

## System Consent Prompts

**No system consent prompts are required for any of the above commands.** All commands operate on:
- Local files (read/write in the worktree)
- GitHub (push to `feat/next16-upgrade` branch — already authorized)
- Turso (existing verified credentials — no new authentication needed)

The only command that may require owner interaction is `scripts/render-deploy.mjs`, which needs `RENDER_API_KEY` — but this is a credential input, not a system consent prompt.

## Release Candidate (Exact Commit)

- **Commit:** `b66a7e9` on branch `feat/next16-upgrade`
- **GitHub:** https://github.com/samuel2064/nightlamp/commit/b66a7e9
- **Push status:** Confirmed on `origin/feat/next16-upgrade`

## What Requires Owner Action

1. **Render API key** — to trigger deploys via CLI (or use Dashboard manually)
2. **CTO independent review** — assign reviewer through PaperclipAI
3. **Production deployment decision** — after staging is verified
