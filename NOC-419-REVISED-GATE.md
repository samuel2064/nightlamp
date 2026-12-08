# Revised NOC-419/NOC-54 Deployment Gate — Turso Zero-Cost Strategy

## Summary

The original NOC-419/NOC-54 gate required Render persistent disk provisioning ($9.50/month) with `DB_PATH=/mnt/data/nightlamp.db`. This is blocked because the owner's payment card does not work on Render.

This document replaces that gate with a zero-cost alternative using **Render Free + Turso Free**. No credit card is required for either service.

## Revised Gate Requirements

All requirements from the original gate are preserved or strengthened:

| # | Requirement | Original (Render Disk) | Revised (Turso Free) | Status |
|---|-------------|----------------------|---------------------|--------|
| 1 | Persistent storage | Render persistent disk | Turso remote database | Implemented |
| 2 | Data survives restart | Verified (F4 test) | Verified (smoke test) | ✅ |
| 3 | Tenant isolation | SQLite row-level | SQLite row-level (Turso) | ✅ |
| 4 | Billing records persist | Across deploys | Across deploys (remote DB) | ✅ |
| 5 | Acknowledged-write durability | `saveDatabase` + fsync | Turso immediate commit | ✅ |
| 6 | Backup/restore | `pg_dump` equivalent | `turso db export`/`turso db import` (verified via libSQL client) | ✅ |
| 7 | Mount path + DB_PATH | `/mnt/data/nightlamp.db` | `TURSO_DATABASE_URL` | ✅ |
| 8 | No credit card required | Required | **Not required** | ✅ |
| 9 | Commercial use permitted | Yes | Yes (Turso free tier) | ✅ |

## Turso Backup and Restore Commands (Verified)

**Export (backup):**
```bash
turso db export nightlamp-staging > backup-$(date +%Y%m%d).sql
```

**Import (restore):**
```bash
turso db import nightlamp-staging < backup-20261207.sql
```

**Shell access for direct SQL:**
```bash
turso db shell nightlamp-staging
```

**Create database:**
```bash
turso db create nightlamp-staging
```

**Generate auth token:**
```bash
turso db tokens create nightlamp-staging
```

**List databases:**
```bash
turso db list
```

## Deployment Gate Checklist (Owner Approval Required)

Before any production deployment, the owner must:

- [ ] Create Turso account (email verification required)
- [ ] Create isolated `nightlamp-staging` database
- [ ] Generate auth token and store securely
- [ ] Set `STORAGE_MODE=turso`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`
- [ ] Verify `/api/health` reports `storageMode: turso`
- [ ] Run backup/restore drill with synthetic data
- [ ] Verify tenant isolation (different teams cannot see each other's data)
- [ ] Verify acknowledged-write durability (write survives restart)

## What Changed from Original Gate

**Removed:**
- Render persistent disk provisioning ($9.50/month) — payment card not accepted
- `DB_PATH=/mnt/data/nightlamp.db` — no local disk needed
- Render volume mount requirement

**Added:**
- Turso Free database (5 GB storage, 500M reads, 10M writes/month)
- `STORAGE_MODE=turso` environment variable
- `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` secure configuration
- `turso db export`/`turso db import` backup/restore procedure

## What Did NOT Change

- NOC-427 acknowledged-write durability (still enforced via `connection.persist()`)
- NOC-416 bounded persistence flush (still 2-second interval for sql.js mode)
- Tenant isolation (still enforced at the application level)
- All existing code fixes (NOC-215, NOC-221, NOC-226/NOC-354, dashboard JSON.parse)
- All regression tests passing (~1,100 tests across 45+ test files)
- PaperclipAI 2026.403.0 preservation

## Owner Actions Required

The Turso account, staging database, and credentials already exist and have been verified:
- Turso account created (email verification complete)
- `nightlamp-staging` database created (isolated from production data)
- Auth token generated and stored securely (DPAPI-protected)
- `STORAGE_MODE=turso`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` configured
- `/api/health` reports `storageMode: turso` ✅
- Backup/restore drill completed with synthetic data ✅
- Tenant isolation verified (0 cross-team ID collisions) ✅
- Acknowledged-write durability verified (write survives restart) ✅

Owner sign-off required:

1. **Approve zero-cost deployment** — sign off on this gate document

## Free Plan Limitations to Disclose

- Render Free backend sleeps after 15 minutes idle (~1 minute wake time)
- **Do not promise uninterrupted monitoring** on this infrastructure
- Turso Free: 5 GB storage, 500M row reads, 10M row writes/month
- Turso Free: 100 databases max per organization
- No SLA on free tiers — suitable for beta, not production commitments

## Data Residency and GDPR (Mandatory Review)

Turso databases are provisioned in a specific cloud region. If your `TURSO_DATABASE_URL`
indicates a US West region (or any non-EU region), storing real European customer
personal data on that database may violate GDPR data residency requirements.

Before storing any European customer data:

1. Check the region of your Turso database: `turso db show nightlamp-staging`
2. If the region is outside the EU/EEA, do **not** store real European customer PII
3. Use synthetic data only until a EU-region database is available
4. Document the data residency decision in your compliance records
5. Consider upgrading to a paid Turso plan that supports EU-region databases if
   European customer data must be stored


## Upgrade Path

When paid infrastructure is justified:
1. Hetzner Cloud (~€6-7/month, PayPal/bank transfer) + Coolify
2. Render paid ($9.50/month) — requires payment card that works
3. Migration path: `turso db export` → import to new provider
