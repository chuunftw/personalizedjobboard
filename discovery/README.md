# Discovery Service (`discovery/`)

Implements contract **C** from [CONTRACTS.md](../CONTRACTS.md): allowlisted ATS feed scanning, email alert lead extraction, pasted URL normalization, safe deduplication, freshness/closure tracking, editable plain-English filters, code-enforced criteria, and semantic + keyword ranking with evidence reasons.

## Exports

From `discovery/index.ts`:

- `scan(db, alerts = [], opts?) => Promise<Job[]>`
  - Fetches allowlisted ATS feeds configured in `settings.feeds` (unless `opts.alertsOnly === true`, which skips employer feeds and feed-based closure tracking so alert-only syncs do not trigger duplicate network scans).
  - Parses job leads from LinkedIn, Indeed, and generic job alert emails in `alerts`.
  - Normalizes, safely deduplicates, and persists jobs under `jobs` (by `id`).
  - Tracks freshness metadata (`firstSeen`, `lastSeen`, `seenCount`, `sources`, `feedUrls`, `closedByFeed`, `closedAt`) under `discovery_meta`.
  - Marks previously-seen open jobs from a feed as `closed: true` only when that exact feed returns a valid, successful response and the job is absent. Failed, timed-out, or invalid feeds never close jobs.
- `paste(db, { url, title?, company?, description? }) => Job`
  - Validates the pasted URL (`https:` only; rejects credentials, localhost, private/IP literals, non-443 ports).
  - Strips tracking parameters and canonicalizes ATS/LinkedIn/Indeed URLs.
  - Extracts structured fields (`mode`, `employment`, `level`, `term`, `pay`, `currency`, `period`, `closed`) without making outbound HTTP requests to untrusted hosts.
  - Safely deduplicates and persists under `jobs`.
- `search(db, query, filters = {}, interpret = false, model?) => Promise<{ jobs, filters, clarifications }>`
  - When `interpret: true`, parses plain-English `query` and optionally calls `model('search', { query, filters })` (null/error fallback to rule-based parser). Explicit caller `filters` take precedence over inferred values; the model cannot loosen explicit constraints.
  - When `interpret: false`, uses caller-supplied `filters` directly so user edits remain authoritative.
  - Enforces all explicit criteria strictly in code (closed status, blocked terms, posting age, term distinct from posting date, employment, level, role family, mode, location, remote regional eligibility, salary/currency/period, unknown policy).
  - Ranks passing jobs with `model('rank', { query, jobs })` (0–100 scores) with deterministic keyword + related-role/skills fallback, attaching concrete evidence reasons.
  - Enforces `minScore` after final ranking.

## Feed Configuration (`settings.feeds`)

Only official HTTPS ATS JSON endpoints (and their shorthand equivalents) are accepted. Non-allowlisted URLs, `http://`, private IPs, `localhost`, credentials, non-443 ports, and redirects to non-allowlisted hosts are rejected.

| Provider | Shorthand | Full Allowlisted URL |
| --- | --- | --- |
| Greenhouse | `greenhouse:<slug>` | `https://boards-api.greenhouse.io/v1/boards/<slug>/jobs?content=true` |
| Lever | `lever:<slug>` | `https://api.lever.co/v0/postings/<slug>?mode=json` |
| Ashby | `ashby:<slug>` | `https://api.ashbyhq.com/posting-api/job-board/<slug>?includeCompensation=true` |

Slugs must match `/^[a-z0-9][a-z0-9_-]{0,80}$/i`.

Example `settings.feeds`:

```json
[
  "greenhouse:willow-labs",
  "lever:northstar-systems",
  "ashby:harbor-robotics",
  "https://boards-api.greenhouse.io/v1/boards/maple-cloud/jobs?content=true"
]
```

Feed fetches enforce:
- `redirect: 'manual'` with at most 2 hops, each re-validated against the allowlist.
- 10 second timeout via `AbortSignal.timeout`.
- 5 MB response size cap.

## Filter Semantics & Ambiguity Policies

- **Term vs. posting date**: `term` (e.g., `Summer 2027`) is extracted only from explicit season+year wording in the job title, location, or description — never derived from `posted`. `maxDays` checks `posted` only.
- **Pay, currency, and period**: Bare `$` in clearly non-US locations is left unknown unless `USD` is explicit. Ranges (e.g., `$30 - $40/hr`) use the conservative lower bound (`30`). `"up to $X"` is not treated as guaranteed minimum pay. Cross-currency (e.g., `CAD` vs `USD`) and cross-period (e.g., `year` vs `hour`) postings are always excluded when `currency` or `period` is set.
- **Exclusive vs. inclusive pay bounds (`Filters.exclusivePay`)**: Queries using `"over"`, `"above"`, `"more than"`, `"greater than"`, `"exceeding"`, or `>` set `exclusivePay: true` (excludes exact `minPay`, e.g., `over $35/hour` excludes `35` and allows `35.01+`). Queries using `"at least"`, `"minimum"`, `"min"`, `"no less than"`, `>=`, `+`, or `"or more"` set `exclusivePay: false` (includes exact `minPay`). `exclusivePay` is parsed strictly in code, never accepted from model output, and preserved across search/background/eligibility via `Filters.exclusivePay` and `evaluateJob`. `strict` controls unknown-field handling only and is orthogonal to `exclusivePay`.
- **Unknown policy (`strict` vs `allowUnknown`)**:
  - Explicit `strict: true` (or strict wording in the query when `interpret: true`, such as `"strictly"`, `"must pay"`, `"only jobs with listed pay/term"`) always excludes unknowns and overrides `allowUnknown: true` from preferences (with a clarification).
  - Otherwise, if `allowUnknown` is explicitly `true`, jobs missing a constrained field are included with an explicit disclosure reason.
  - Otherwise, if `allowUnknown` is explicitly `false`, jobs missing a constrained field are excluded.
  - Otherwise, `strict: false` implies inclusive (`allowUnknown: true`); unset implies strict (`allowUnknown: false`).
  - Conflicting known values (e.g., wrong currency, wrong period, pay below `minPay`, wrong term, remote restricted to another region, blocked term, closed job) are always excluded regardless of `allowUnknown`.
- **Remote regional eligibility**: When `region` is set (e.g., `US`, `CA`, `UK`, `EU`, `EMEA`, `NA`, `GLOBAL`), remote postings explicitly restricted to another region are rejected; bare `"Remote"` postings without region details are treated as unknown.
- **Remote OR location**: Queries worded like `"remote or New York"` match either eligible remote roles OR roles in the listed location. Queries without `"remote or ..."` apply standard AND semantics.
- **Clarifications**: Surfaces ambiguities such as missing currency/period, missing term year, unspecified remote region, and counts of jobs excluded due to unknown fields.

## Deduplication

Deduplicates safely by:
1. Canonical ATS/job-board ID (`greenhouse:<board>:<id>`, `lever:<site>:<id>`, `ashby:<org>:<id>`, `linkedin:<id>`, `indeed:<jk>`).
2. Normalized URL (tracking parameters stripped).
3. Normalized `(company, title, location)` only when there are no conflicting ATS IDs (same ATS), `term`, `employment`, or `mode`.

Merges preserve the existing `id`, prefer higher-authority source metadata (`ATS > paste > email`), and never reopen a closed job from a lower-authority lead.

## Known Limits

- Pasted URLs are parsed locally and are not fetched over HTTP (prevents SSRF against arbitrary hosts).
- Pay ranges are represented using a single `Job.pay` value (the lower bound) to fit `core/types.ts`.
- Email lead extraction relies on HTML anchors or `https://` lines in alert bodies and may miss heavily obfuscated redirect wrappers without job IDs.
