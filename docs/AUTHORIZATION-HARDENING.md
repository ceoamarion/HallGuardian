# Authorization repair (2026-12-07)

This branch changes backend authorization only; it is not a deployment or security certification.

- A random JWT_SECRET of at least 32 characters is now mandatory, before database initialization.
- No default owner credentials are created. Optional bootstrap requires explicit SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD (16+ characters). Passwords are never logged. Remove bootstrap environment variables after initial provisioning.
- `/api/auth/register` now requires an authenticated active SUPER_ADMIN. It can create only SCHOOL_ADMIN, TEACHER or STAFF accounts assigned to a school; passwords require 12+ characters. Public self-registration is deliberately unavailable until verified invitations/onboarding are implemented. The existing registration page must not be advertised as public onboarding.
- Authorization reloads active status, role and tenant from SQLite on each request. SCHOOL_ADMIN replaces the invalid ADMIN role in existing route policies.
- School IDs in body/query/paths must match the authenticated school for non-owner accounts. Student and location resources are checked against their tenant before reads or writes. Cross-tenant resource IDs receive404.
- District administration and STAFF scanning are not enabled by this limited repair; those roles remain denied where not explicitly allowed.

Run `cd HallGuardian && npm ci && npm run test:security`. The Node test suite creates synthetic accounts in a temporary SQLite database, starts a loopback server on an ephemeral port, verifies allow/deny behavior, and removes the database. It never reads an existing application DB or calls production. Existing CI API tests now provision their auth fixture through the explicitly configured test owner.

Before production: rotate any previously used fallback signing secret/bootstrap password, review previous registrations and logs privately, configure secure unique secrets, test the full UI and existing API suite, and implement rate limits, invitations, schema validation and audit logging. Existing real data has not been inspected or changed. Tenant enforcement checks existing routes; future resource routes need the same ownership guard and tests.

## Verified locally

2026-12-07, Linux / Node24.22.3, branch `codex/hallguardian-authorization-hardening`:

- `node --check HallGuardian/server.js`: pass.
- `cd HallGuardian && node --test test/authorization.test.js`: 16 tests pass, 0 fail (843.897ms).
- Existing `npm test`, with VITE_API_URL pointing to a separate ephemeral-data localhost server: all42 tests across5 files pass (4.14s).
- `git -c core.whitespace=cr-at-eol diff --check`: pass. Existing server/package CRLF preserved.

Native dependency limitation: `npm ci` on Node24 fails while building unused better-sqlite3 9.x. For these local checks, installed the locked dependencies with `npm ci --ignore-scripts` then built the actual runtime driver with `npm rebuild sqlite3`; neither dependency versions nor lockfile changed. Existing CI uses Node20; remote CI result is not asserted here. No production deployment performed.
