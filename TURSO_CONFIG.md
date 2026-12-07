# Nightlamp Turso Configuration Instructions

## Environment Variables

| Variable | Required | Description | Example |
|----------|----------|-------------|---------|
| `STORAGE_MODE` | Yes | Storage backend selector | `turso` |
| `TURSO_DATABASE_URL` | Yes | Turso database URL | `libsql://nightlamp-staging-<org>.turso.io` |
| `TURSO_AUTH_TOKEN` | Yes | Turso authentication token | `<token>` |

## How to Set (Never Expose the Token)

### Option 1: `.env` file (local development only)
Create `src/.env` in the Nightlamp worktree:
```
STORAGE_MODE=turso
TURSO_DATABASE_URL=libsql://nightlamp-staging-<org>.turso.io
TURSO_AUTH_TOKEN=<your-auth-token>
```

**Never commit `.env` to version control.** It is already gitignored.

### Option 2: Shell export (session-only)
```bash
export STORAGE_MODE=turso
export TURSO_DATABASE_URL=libsql://nightlamp-staging-<org>.turso.io
export TURSO_AUTH_TOKEN=<your-auth-token>
```

### Option 3: Render environment variables (future paid deployment)
Set via Render dashboard or CLI:
```bash
render env set STORAGE_MODE=turso
render env set TURSO_DATABASE_URL=libsql://nightlamp-staging-<org>.turso.io
render env set TURSO_AUTH_TOKEN=<your-auth-token>
```

## Security Rules (Mandatory)

1. **NEVER** include `TURSO_AUTH_TOKEN` in GitHub issues, comments, PRs, or commits
2. **NEVER** log `TURSO_AUTH_TOKEN` to stdout/stderr or application logs
3. **NEVER** include `TURSO_AUTH_TOKEN` in frontend code or client-side bundles
4. **NEVER** commit `.env` or any file containing the token to git
5. **ALWAYS** use `render env set` or shell exports, never `echo` the token in scripts
6. **ALWAYS** rotate the token if it is accidentally exposed

## Token Creation

1. Log in to Turso dashboard: https://turso.tech/
2. Create database: `nightlamp-staging` (isolated, not production)
3. Generate auth token: `turso db tokens create nightlamp-staging`
4. Copy the token immediately — it cannot be retrieved again
5. Store it in your password manager, not in plain text files

## Verification

After setting the variables, verify the application starts in Turso mode:
```bash
npm run dev
# Look for: [Nightlamp] Starting with storage mode: turso
```

The `/api/health` endpoint should report `"storageMode": "turso"`.
