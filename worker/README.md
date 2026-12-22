# Worker & Gmail OAuth Integration

This module implements the durable SQLite worker library (`worker/`) and read-only Gmail OAuth routes (`app/api/gmail/`).

## Library Exports (`worker/index.ts`)

`worker/index.ts` is library-only (no background timers or side effects on import). Astra's runner invokes `tick(db, hooks)` every 10 seconds.

- `enqueue(db, job, packet, opts?)` — Idempotently queues an application in `records` bucket `applications`.
- `tick(db, hooks, opts?)` — Recovers stale scan, Gmail sync, and attempt leases; honors `settings.paused`; runs periodic Gmail sync on its own independent schedule/lease (forwarding pure job-alert leads once to `hooks.alerts` without creating attention items; Gmail outages never stop discovery); runs `hooks.scan([])` independently; auto-enqueues eligible discovered jobs when `settings.autoApply` is enabled (a single failed draft does not block subsequent jobs); rechecks eligibility/answers/daily quota (refreshing the packet via `hooks.draft` when retrying after `needs_answers`); records an atomic unique attempt before send; executes the connector with timeout; and handles receipts, uncertain outcomes, manual handoffs, and safe exponential-backoff retries.
- `state(db, opts?)` — Returns `{ applications, attention, nextScan, scanning, lastScan?, gmail }`.
- `manual(db, job, status, date, opts?)` — Records a manual application or status/outcome entry.
- `correct(db, id, status, opts?)` — Applies an explicit manual status/outcome correction and updates any active `uncertain` attempt ledger row.
- `resolve(db, id, value?, opts?)` — Resolves attention items (`reconcile_submission`, `manual_handoff`, `resolve_conflict`, `review_match`, `review_unmatched`, `deadline`, `needs_answers`, `apply_failed`, `retry_exhausted`).
- `sync(db, opts?)` — Runs bounded-lookback Gmail alert sync (or processes injected fixture alerts) through the deterministic matcher and returns sanitized `Alert[]` in memory only.
- `syncLeads(db, opts?)` — Same sync path for manual sync callers that need to import job-alert leads: returns only transient `leadAlerts` (`Alert[]`), keeps tracked status updates processed, and throws a safe sanitized error on failure.
- `disconnect(db, env?)` — Deletes encrypted OAuth tokens and pending OAuth states and marks Gmail disconnected.

## Connector Model

- Default connector is **fixture-only dry run** (`fixtureConnector`).
- Only jobs with `source: 'fixture' | 'mock'` execute in dry-run mode (`settings.live === false`), returning a deterministic receipt `dry-run-<suffix>`.
- Unsupported / external live jobs are never submitted automatically. They remain in `needs_handoff` status with their prepared `packet` intact and an actionable `manual_handoff` attention item linking to `job.url`.

## Submission Safety & Recovery

- Partial unique SQLite index `idx_worker_attempts_job_active` enforces at most one active (`claimed`, `succeeded`, or `uncertain`) attempt per `job_id` across concurrent processes.
- `BEGIN IMMEDIATE` transactions gate both the initial lease claim and the pre-send `send_started_at` stamp (rechecking `settings.paused` and `settings.dailyCap` right before calling the connector).
- Timeouts or crashes after `send_started_at` transition to `uncertain` (never blind-retried) and create a `reconcile_submission` attention item (`confirm_submitted`, `retry_safe`, `mark_failed`).
- Crashes before `send_started_at` are safely released back to `queued`.
- Transient connector failures retry with exponential backoff up to `maxAttempts` (default `3`).

## Deterministic Alert Matching & Privacy

- Supports LinkedIn, Indeed, and generic ATS/recruiter alerts.
- Matching order:
  1. `threadId`
  2. Extracted requisition ID (`REQ-...`, `Req #...`, `Job ID: ...`, `[AB-123]`)
  3. Normalized company + role token overlap + timing window (`[-1d, +120d]`)
- Pure job advertisements / digest alerts (LinkedIn/Indeed job-alert leads) are deduped by hash only, create no attention items, and are forwarded transiently in memory once to `hooks.alerts(leads)`.
- Ambiguous ties create `review_match` attention items; unmatched application-status alerts create `review_unmatched` attention items.
- Duplicate message hashes and same-day semantic duplicates are ignored.
- Older events (`eventDate < updated - 5m`) and lower-rank stages never regress status or overwrite outcomes.
- Pipeline stage (`status`) and final `outcome` (`offer`, `rejected`, `withdrawn`) are stored separately. Newer conflicting outcomes create `resolve_conflict` attention items.
- Stated deadlines (`due`, `deadline`, `complete by`, `respond by`, `within N days/hours`) create actionable `deadline` attention items.
- **No raw email content is stored or logged.** `worker_alert_dedup` stores only SHA-256 hash, source, event type, application ID, and timestamps.

## Gmail OAuth Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `GMAIL_CLIENT_ID` | For OAuth | Google OAuth 2.0 client ID |
| `GMAIL_CLIENT_SECRET` | For OAuth | Google OAuth 2.0 client secret |
| `GMAIL_REDIRECT_URI` | For OAuth | Callback URL, e.g. `http://127.0.0.1:3000/api/gmail/callback` |
| `GMAIL_EXPECTED_EMAIL` | For OAuth | Required allowlisted Gmail address; callback fails closed on mismatch |
| `GMAIL_TOKEN_KEY` | For OAuth | 32-byte key (64 hex chars or base64) used for AES-256-GCM token encryption at rest |
| `GMAIL_LABEL` | Optional | Default Gmail label filter (overridden by `settings.label` when set). A nonempty label is required before any real OAuth Gmail fetch; mailbox-wide sync is disabled. |
| `GMAIL_LOOKBACK_DAYS` | Optional | Default lookback window clamped to `1..90` days (overridden by `settings.lookbackDays`) |

Scope is strictly limited to `https://www.googleapis.com/auth/gmail.readonly`. Any token response granting broader send/modify/compose scopes is rejected before storage.

## Gmail API Routes

- `GET /api/gmail` — Starts read-only OAuth flow (PKCE `S256` + single-use `state`, `302` redirect to Google). Returns `503` JSON when env vars are missing.
- `GET /api/gmail?format=json` (or `?action=status`) — Returns safe connection metadata only (never tokens).
- `GET /api/gmail/callback` — Verifies single-use state, exchanges code, enforces `gmail.readonly` scope and `GMAIL_EXPECTED_EMAIL` match, stores AES-256-GCM encrypted tokens in SQLite. Redirects to `/?gmail=connected` or `/?gmail=error&reason=...` (or returns JSON when `Accept: application/json` / `?format=json`).
