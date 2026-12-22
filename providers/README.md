# Providers (`providers/`)

Independent runtime adapters (`mock`, `openai`, `gemini`), strict structured-output validation, minimum-data projection, per-run usage accounting, and an atomic cross-process monthly USD budget cap backed by SQLite (`provider_ledger`).

## Exports

- `createModel(db, deps?)`: returns an async `Model` function `(task, input) => Promise<unknown | null>`. Returns `null` on fallback (missing key, cap reached, invalid input/output, or provider error).
- `usage(db, opts?)`: returns `{ spent, reserved, limit }` in USD for the UTC calendar month (`YYYY-MM`).
- `runUsage(db, runId)`: returns per-run call counts, token counts, settled/uncertain spend, and in-flight reserved cost.
- `ALLOWED_EVENTS`: allowlisted classification enum (`applied`, `confirmation`, `assessment`, `interview`, `offer`, `rejection`, `withdrawn`, `follow_up`, `action_required`, `other`).

## Environment Configuration

All API keys are read from environment variables only (never stored in SQLite, never placed in URLs, never logged).

| Variable | Default | Notes |
| --- | --- | --- |
| `OPENAI_API_KEY` | none | Sent via `Authorization: Bearer` header. Missing key falls back to `null`. |
| `OPENAI_MODEL` | `gpt-4o-mini` | Must match pricing table or override rates below; unknown models use conservative fallback pricing. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Must use `https:` (or `http:` for loopback `127.0.0.1` / `localhost` / `[::1]` only). No query/credentials. |
| `OPENAI_TIMEOUT_MS` | `15000` | Clamped to `100..120000` ms. Falls back to `PROVIDER_TIMEOUT_MS` then `15000`. |
| `OPENAI_INPUT_USD_PER_MTOK` | table/fallback | Optional non-negative override per 1M input tokens. Invalid values fall back to conservative upper bound. |
| `OPENAI_OUTPUT_USD_PER_MTOK` | table/fallback | Optional non-negative override per 1M output tokens. Invalid values fall back to conservative upper bound. |
| `GEMINI_API_KEY` | none | Sent via `x-goog-api-key` header (never `?key=` query param). Missing key falls back to `null`. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Must match pricing table or override rates below; unknown models use conservative fallback pricing. |
| `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` | Same URL restrictions as `OPENAI_BASE_URL`. |
| `GEMINI_TIMEOUT_MS` | `15000` | Clamped to `100..120000` ms. Falls back to `PROVIDER_TIMEOUT_MS` then `15000`. |
| `GEMINI_INPUT_USD_PER_MTOK` | table/fallback | Optional non-negative override per 1M input tokens. |
| `GEMINI_OUTPUT_USD_PER_MTOK` | table/fallback | Optional non-negative override per 1M output tokens. |
| `PROVIDER_TIMEOUT_MS` | `15000` | Shared default timeout for both providers. |

## Pricing Table (USD per 1M tokens)

Standard published rates verified on `2026-12-22`. Cached-input discounts are intentionally ignored, and Gemini `thoughtsTokenCount` (plus any gap to `totalTokenCount`) is billed at the output rate.

### OpenAI

| Model | Input ($/1M) | Output ($/1M) |
| --- | ---: | ---: |
| `gpt-4o-mini` (default) | 0.15 | 0.60 |
| `gpt-4.1-mini` | 0.40 | 1.60 |
| `gpt-4.1-nano` | 0.10 | 0.40 |
| `gpt-4.1` | 2.00 | 8.00 |
| `gpt-4o` | 2.50 | 10.00 |

### Gemini

| Model | Input ($/1M) | Output ($/1M) |
| --- | ---: | ---: |
| `gemini-2.5-flash` (default) | 0.30 | 2.50 |
| `gemini-2.5-flash-lite` | 0.10 | 0.40 |
| `gemini-2.5-pro` | 2.50 | 15.00 |
| `gemini-2.0-flash` | 0.10 | 0.40 |

### Unknown Model / Invalid Override Fallback

- Input: `$15.00` / 1M tokens
- Output: `$60.00` / 1M tokens

Verify current vendor pricing before raising `settings.monthlyUSD` or switching to a newly released model.

## Conservative Monthly Cap & Atomicity

- Cap comes from `settings.monthlyUSD` (default `0`, blocking all live calls until raised).
- Internal accounting uses integer microdollars (`1 USD = 1_000_000`). Limits round **down** (`Math.floor`); reservations and actual charges round **up** (`Math.ceil`).
- Before every live HTTP call, `reserveBudget` executes inside SQLite `BEGIN IMMEDIATE` to atomically check `spent + reserved + estimate <= limit` and insert a `'reserved'` row. This serializes concurrent calls across OS processes sharing the same SQLite database.
- Pre-call reservation estimate: `ceil((ceil(utf8PayloadBytes / 2) + 256) * inputRate + maxOutputTokens * outputRate)` multiplied by `1.15`.
- Task `maxOutputTokens` caps: `search=512`, `rank=1024`, `draft=512`, `classify=128`.
- Outcome accounting:
  - `settled`: HTTP 200 with valid usage metadata (including invalid/refused model output, because the provider billed those tokens). Counts `actual_micros` toward `spent`.
  - `released`: HTTP `401`, `403`, `404`, `429` only (rejected before execution). Counts `0` toward `spent`.
  - `uncertain`: network error, timeout/abort, HTTP `400`/`408`/`422`/`5xx`/other, malformed JSON, or missing usage metadata. Conservatively counts `MAX(reserved_micros, actual_micros)` toward `spent`.
  - `reserved` (in-flight or crashed process): remains counted in `reserved` across processes until reconciled.

## Minimum Data & Privacy

- `search`: sends only trimmed `query` (max 500 chars) and allowlisted `filters` keys.
- `rank`: sends only `query` and up to 50 jobs with `{id, title, company, location, mode?, term?, level?, employment?, pay?, currency?, period?, description? (max 400 chars)}`. Strips URLs, sources, questions, and unknown fields. Wire format uses `{items:[{id,score}]}` for strict JSON Schema compatibility and returns `{scores: Record<string, number>}`.
- `draft`: sends only job essentials (no URL/source) and up to 50 **verified** facts (`{id, text}`, stripping `source` and `conflict`). Unverified facts are never sent and cannot be returned.
- `classify`: sends only `{text}` (max 2000 chars).
- No secrets, prompts, job text, facts, email text, or raw provider bodies are logged or persisted in `provider_ledger`. Only short static error codes (e.g. `http_429`, `timeout`, `invalid_output`) are recorded.
