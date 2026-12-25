# Grafana Cloud Observability Spike & Implementation Plan (#71)

- **Date:** 2026-12-25
- **Status:** Spike complete; Phases 1–2 implemented on `staging` (#93, #94) and verified live on `taiwanhaul-staging`; Phase 3 (dashboard + prod cold-start baseline) pending after `staging → main` promotion (tracks GitHub Issue #71).
- **Goal:** Keep Cloudflare Workers as the deployment/runtime platform while viewing latency, error rate, and logs in Grafana Cloud (Free Tier) without running Prometheus pull infrastructure.
- **Hard constraints:** Never export raw `/api/search?q=` Query text, `searchTerms`, request URL query strings, or visitor PII; update `/privacy` across all 7 Locales before enabling production export.

## Primary-Source Verification (3 Gates)

### 1. Cloudflare Free Plan & OTLP Export

- **Pricing & limits:** Per [Cloudflare Observability Pricing](https://developers.cloudflare.com/observability/pricing/) (effective 2026-12-01), the **Free plan** includes **0.5 GB/day ingestion** and **7-day retention**. When the daily allowance is reached, Cloudflare pauses ingestion until 00:00 UTC reset with no overage billing.
- **Native OTLP export:** Per [Workers OpenTelemetry Export](https://developers.cloudflare.com/workers/observability/opentelemetry-export/) (updated 2026-11-12) and [Export to Grafana Cloud](https://developers.cloudflare.com/observability/export/opentelemetry/grafana-cloud/), Cloudflare supports exporting **Workers Logs** (Grafana Loki: `https://otlp-gateway-<REGION>.grafana.net/otlp/v1/logs`) and **Workers Traces** (Grafana Tempo: `https://otlp-gateway-<REGION>.grafana.net/otlp/v1/traces`) over OTLP/HTTP JSON. Setting `persist: false` exports telemetry to the external destination without storing a copy in Cloudflare.
- **Known limitation:** Workers infrastructure metrics and custom metrics cannot be exported through OpenTelemetry. Latency and error-rate panels in Grafana Cloud must be derived from exported Logs (LogQL) or Traces.
- **Unverified account gate (Phase 0):** Official docs do not list a Paid-only restriction for OTLP destinations, but the operator must still verify in Cloudflare Dashboard (`Observability → Destinations → OpenTelemetry → Add destination`) on the actual account that creating a destination succeeds on the Free plan before editing Wrangler config.

### 2. Privacy & Exported Fields Audit (`/api/search?q=...` & PII)

- **Worker application logs (`apps/web/worker/router.ts`):** `GET /api/search` emits one allowlisted structured JSON `console.log` entry (`event: "api_search"`) containing only coarse fields: `status`, `queryLength`, allowlisted `locale`/`market` (or `"invalid"`), `resultCount`, `fxApplied`, `coldStart`, `searchMs`, `fxMs`, `totalMs`, and fixed `errorCode` — never raw Query text, `searchTerms`, request URLs, or PII. (Non-`GET` requests return `405` before logging.)
- **Wrangler config (`apps/web/wrangler.json`):** Originally set `observability.enabled: true` and `observability.logs.invocation_logs: false` without `observability.redact_query_string: true`. Phases 1–2 (#93, #94) added `redact_query_string: true`, `logs.enabled: true`, `logs.persist: true`, `traces.enabled: false`, and separate `grafana-logs-staging` / `grafana-logs-prod` destinations.
- **Query-string redaction:** Per [Workers Logs docs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), `observability.redact_query_string: true` strips query strings from request URLs in **both logs and traces** (defaults to `false`). Default redaction only masks auth/token/secret-named parameters, **not** `q`, so `redact_query_string: true` is mandatory.
- **Recommended minimal surface:** Start with **Logs-only export** (`logs.enabled: true`, `logs.invocation_logs: false`, `traces.enabled: false`, `observability.redact_query_string: true`), scoped to `env.staging` first. Verify with a canary request (`/api/search?q=canary-privacy-check&locale=en&market=SG`) by inspecting the raw Loki payload to prove zero leakage of `canary-privacy-check`, query parameters, IP addresses, or visitor PII.

### 3. `/privacy` Notice Alignment (`apps/web/privacy.html`, all 7 Locales)

- Current notice states that Cloudflare Workers observability is enabled with `invocation_logs` turned off, lists outdated retention (`3 days on Free`, vs Cloudflare's 2026-12-01 `7 days`), and does **not** mention exporting Worker console logs or telemetry to Grafana Cloud.
- All 7 Locales (`en`, `zh-TW`, `zh-CN`, `th`, `vi`, `ms`, `fil`) and the `Last updated` date in `apps/web/privacy.html` must be updated before enabling production OTLP export.

## Phased Implementation Plan (Next Session)

### Phase 0 — Operator Prerequisite (No Code Changes)
1. Confirm in Cloudflare Dashboard (`Observability → Destinations → OpenTelemetry`) that the Free plan allows adding an OTLP destination.
2. In Grafana Cloud (`Connections → Add new connection → OpenTelemetry (OTLP)`), create a scoped token and copy `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`.
3. Create a staging Logs destination in Cloudflare named `grafana-logs-staging` pointing to `https://otlp-gateway-<REGION>.grafana.net/otlp/v1/logs`.

### Phase 1 — Staging-Only Config & Canary Privacy Audit
1. Branch from `origin/staging`.
2. In `apps/web/wrangler.json`, add staging-only `env.staging.observability` (`enabled: true`, `redact_query_string: true`, `logs: { enabled: true, invocation_logs: false, destinations: ["grafana-logs-staging"], persist: false | true }`). Leave root `observability` (production) unchanged in Phase 1.
3. Run tests/typecheck/build, obtain independent review PASS, and open an issue PR to `staging`.
4. After deploy to `taiwanhaul-staging`, send canary requests (`GET /api/search?q=canary-privacy-check&locale=en&market=SG` and a validation-only `POST /api/contact`). Inspect the received payload in Grafana Cloud Loki to confirm zero raw Query text, query strings, or PII.

### Phase 2 — `/privacy` Update & Production Opt-In
1. Update `apps/web/privacy.html` across all 7 Locales to reflect current Cloudflare log retention (7 days on Free) and Grafana Cloud OTLP log export.
2. Create `grafana-logs-prod` in Cloudflare Dashboard and update root `observability` in `apps/web/wrangler.json` to set `"redact_query_string": true` and wire production `observability.logs.destinations` (`["grafana-logs-prod"]`).
3. Pass independent review, verify on staging, and promote via `staging → main` release PR.

### Phase 3 — Minimal Dashboard & Cold-Start Baseline
1. Build a minimal Grafana Cloud LogQL dashboard over `event == "api_search"` showing `searchMs` / `totalMs` p50 & p95 split by `coldStart`, HTTP status / error rate, and `fxApplied` rate.
2. Record the remaining production `coldStart == true` latency baseline in `docs/architecture.md` (currently noted as pending).

## Other Backlog Context

- Local branch `docs/sync-adr0005-and-best-match` updates `AGENTS.md` (ADR 0005 alignment), `docs/product-spec.md` (`P0-3 Best Match` marked `Implemented`), and adds this spike note; it requires independent review PASS before pushing/opening an issue PR to `staging`.
- Remaining GitHub Project #4 Backlog items: `Add brands` (ADR 0005 plain `fetch` only — no Browser Run) and `Operator-only: Account API token & Ruleset 27693249 check`.
