# TaiwanHaul Architecture Notes

Related documents: [Product Spec](product-spec.md), [Glossary](../CONTEXT.md), [ADR 0001 — Search Reads a Prebuilt Index](adr/0001-search-reads-prebuilt-index.md), [ADR 0002 — SPA Without SSR](adr/0002-spa-without-ssr.md), [ADR 0004 — Daily Price Collection from Brand-Run Shops (Superseded)](adr/0004-daily-collection-from-brand-shops.md), and [ADR 0005 — Automated Daily Price Refresh for Curated Brand-Shop Offers](adr/0005-automated-refresh-for-curated-brand-offers.md).

## Current Architecture

The web app is a Vite-built React 19 + TypeScript SPA in `apps/web`. `apps/web/index.html` mounts the app; Vite builds the client and static `privacy.html` entry into `apps/web/dist/`. Tailwind CSS v4 is compiled by `@tailwindcss/vite`; the Cloudflare Vite plugin runs the Worker locally. Workers serves the built assets; `apps/web/wrangler.json` routes `/api/*` through the Worker and uses SPA fallback elsewhere.

### Layout and URL parameters

The web app lives in `apps/web`: `index.html`, `privacy.html`, `src/` (React app), `worker/` (contact API), `public/` (static assets), and `tests/`. `apps/search-api/` contains the Go proof of concept; `apps/trailer/` contains the separate Remotion project. `dist/` is generated output. The web app's `wrangler.json` configures the Worker and assets.

Visitors can set `?lang=en|zh-TW|zh-CN|th|vi|ms|fil`, `?market=SG|MY|TH|VN|PH`, and `?q=pineapple%20cake`.

### Localization

Supported locales are English, Traditional Chinese, Simplified Chinese, Thai, Vietnamese, Malay, and Filipino; Singapore uses English or Chinese, and `tl` maps to Filipino. Locale and Market resolution prefer URL parameters, then saved choices in `localStorage`, then browser languages/region hints, then defaults (`en` and the inferred/default market). React messages use `t()`; localized data uses `pick()`. To add a locale, add `apps/web/src/Lib/data/locales/<code>.ts`, register it in `LOCALES` in `apps/web/src/Lib/i18n.ts`, and add translations/data as needed. Tests check message keys and localized data. Thai, Vietnamese, Malay, and Filipino copy is first-pass and needs native-speaker review before launch.

### Search boundary

The Search UI calls `/api/search` with Query, Locale, and Market. The generated OpenAPI types describe the response: Products with one Variant, Offers, and Chinese Search Terms.

Search results are one card per Variant. A Price is shown only when its amount and checked date are present and its age is 0–30 whole Asia/Taipei days; older, missing, or future dates hide the Price. Homepage Discovery still uses its curated static Products. Query appears in the browser URL (`?q=`); Unmet Demand is not recorded.

The web Worker's daily 01:00 UTC cron refreshes a single D1 `fx_rates` row from ExchangeRate-API. Only a valid response replaces the previous snapshot. `/api/search` reads it only for priced Offers and adds `localEstimate` with the provider's FX date, never the table. Search never calls the provider. Unavailable, invalid or older-than-48-hour snapshots leave the search response unchanged. See [Product Spec rule 23](product-spec.md).

`/api/search` attaches a `Server-Timing` header (`search;dur=…, fx;dur=…, total;dur=…`) and emits one allowlisted structured JSON log line (`event: "api_search"`) containing only coarse fields (`status`, `queryLength`, allowlisted `locale`/`market` or `"invalid"`, `resultCount`, `fxApplied`, `coldStart`, timings, and fixed `errorCode`) — never raw `Query` text, `searchTerms`, request URLs, or PII.

### Release health check

`GET /api/health` (`apps/web/worker/health.ts`) returns `Cache-Control: no-store` JSON reporting the build-time git SHA (`__GIT_SHA__`, injected by `apps/web/vite.config.ts` from `GITHUB_SHA` or `git rev-parse HEAD`), D1 connectivity (`SELECT 1`), and FX snapshot freshness (never the rate table):

- **Healthy (`200`, `status: "ok"`):** D1 responds and the FX snapshot is valid and ≤48 hours old.
- **Degraded (`200`, `status: "degraded"`):** D1 responds, but the FX snapshot is missing, invalid, or >48 hours old. Search still serves TWD Prices without Local Estimates ([Product Spec rule 23](product-spec.md)).
- **Unhealthy (`503`, `status: "unhealthy"`):** D1 fails (`checks.d1: "error"`).

`scripts/smoke.sh <base-url> [expected-sha]` checks `/api/health` on every deploy and rollback. Deploys in `.github/workflows/test.yml` pass `"$GITHUB_SHA"`, and `.github/workflows/rollback.yml` requires `expected_sha` (40-char hex) and passes it to `smoke.sh`, so SHA mismatch or D1 failure fails the check, while degraded FX passes.

> **Rollback caveat (pre-`#70` Workers):** rolling back to a Worker version built *before* `#70` will fail the `/api/health` step in `scripts/smoke.sh` because that older version does not serve `/api/health` (SPA fallback returns HTML). If you must roll back to a pre-`#70` version, run `rollback.yml` (the `wrangler rollback` step still executes before `smoke.sh`) and verify the rolled-back version manually via `wrangler deployments list` plus `/`, `/api/search`, and `/api/contact`, or redeploy a reverted commit.

### Go/WASM latency benchmark

In the generated `syumai/workers-go` wrapper (`apps/search-api/build/worker.mjs:18-43`), module loading (`mod = await loadModule()`) runs once per Worker isolate on its first `/api/search` call, whereas `new Go()`, `new WebAssembly.Instance(mod, ...)`, `go.run(instance, ctx)`, and `await readyPromise` run on **every** `/api/search` request even when the isolate is warm.

> **Status:** Local `workerd` baseline and warm production (`taiwanhaul.com`) numbers are recorded below. Production cold-isolate numbers (`coldStart == true`) still require reading Cloudflare Workers Observability Logs after isolate eviction.

#### Local `workerd` baseline (2026-12-16)

Measured locally on macOS arm64 against the built Worker (`apps/web/dist/taiwanhaul/wrangler.json`, `app.wasm` 9.8 MB) running in `wrangler dev` (`workerd`) with fixture D1 data (`0001_product_index.sql`, `0002_fx_rates.sql`, `fixture.sql`). Note: `workerd` quantizes `performance.now()` to 1 ms, so `Server-Timing` values are whole milliseconds. Percentiles below use the nearest-rank method (`sorted[Math.ceil(p * n) - 1]`).

| Measurement | Samples | p50 (ms) | p95 (ms) | What it actually includes |
|---|---:|---:|---:|---|
| Cold-process `GET /api/health` RTT | 5 | 127.6 | 132.8 | Fresh local `wrangler dev` (`workerd`) isolate boot + HTTP loopback + D1 `SELECT 1` + `fx_rates` check (no WASM) |
| Cold-process `GET /api/search` RTT | 10 | 202.9 | 247.1 | Fresh local `workerd` isolate boot + HTTP loopback + first `loadModule()` + WASM init + D1 search |
| First-search `Server-Timing: search` | 10 | 76.0 | 99.0 | In-handler timer only (starts after isolate boot): first `loadModule()` + first `WebAssembly.Instance` + `go.run` + D1 search |
| Warm `GET /api/search` `Server-Timing: search` | 30 | 8.0 | 12.0 | In-handler timer on warm isolate: per-request `WebAssembly.Instance` + `go.run` + D1 search (`mod` cached) |
| Warm `GET /api/search` RTT | 30 | 10.6 | 14.4 | Full local HTTP round-trip on warm isolate (WASM re-init + D1 search + FX check) |
| Warm `GET /api/health` RTT | 30 | 1.7 | 2.2 | Full local HTTP round-trip on warm isolate (pure TS + `SELECT 1` + `fx_rates`, no WASM; different D1 workload than search) |

**Scope note on separation:** `router.ts` starts its `search` timer inside the fetch handler (after Worker isolate startup), so `Server-Timing: search` (and `coldStart: true` in `api_search` logs) captures first-request `loadModule()` + WASM init + D1 search rather than isolate startup itself. Likewise, `Warm /api/search` and `Warm /api/health` execute different D1 queries and handler paths, so comparing them does not isolate WASM instantiation time from Go/D1 query execution.

#### Reproducing locally

```sh
# 1. Build Go/WASM and web Worker
bun run build

# 2. Seed a fresh local D1 state directory
PERSIST_DIR=$(mktemp -d)
for f in apps/search-api/migrations/0001_product_index.sql \
         apps/search-api/migrations/0002_fx_rates.sql \
         apps/search-api/testdata/fixture.sql; do
  bunx wrangler d1 execute DB --local --persist-to "$PERSIST_DIR" \
    -c apps/web/dist/taiwanhaul/wrangler.json --file "$f"
done

# 3. Start wrangler dev in THIS SAME terminal (which holds $PERSIST_DIR):
bunx wrangler dev -c apps/web/dist/taiwanhaul/wrangler.json --persist-to "$PERSIST_DIR" --port 8787

# 4. In a SECOND terminal (no env vars needed), run warm measurements (30 sequential requests after 1 warmup):
curl -sS -o /dev/null 'http://127.0.0.1:8787/api/search?q=pineapple&locale=en&market=SG'
for i in $(seq 1 30); do
  curl -sS -D - -o /dev/null -w 'rtt_s=%{time_total}\n' \
    'http://127.0.0.1:8787/api/search?q=pineapple&locale=en&market=SG' \
    | grep -iE '^(server-timing:|rtt_s=)'
done
# Note: curl %{time_total} is in seconds (multiply by 1000 for milliseconds).
# Cold-process measurement: in Terminal 1, restart `wrangler dev ... --persist-to "$PERSIST_DIR"` before each single request in Terminal 2 (10 runs for /api/search, 5 for /api/health).
# Compute nearest-rank p50/p95 in Bun/Node:
#   const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.ceil(p * xs.length) - 1];
```

#### Production warm measurement (2026-12-17)

Measured against production `https://taiwanhaul.com` (deployed SHA `6e5d68a`, Cloudflare edge colo `TPE`, after 1 warmup request, with 200 ms spacing on `/api/search`). Rapid sequential `/api/search` bursts hit Cloudflare WAF rate limiting (`7` of `30` requests returned HTTP `429`), so `/api/search` percentiles below are computed over the `23` HTTP `200` responses using nearest-rank (`sorted[Math.ceil(p * n) - 1]`).

| Measurement | Samples | p50 (ms) | p95 (ms) | What it actually includes |
|---|---:|---:|---:|---|
| Warm `GET /api/health` RTT | 30 | 92.0 | 110.3 | Client-to-`TPE` HTTPS RTT + pure TS handler + D1 `SELECT 1` + `fx_rates` check (no WASM) |
| Warm `GET /api/search` `Server-Timing: search` | 23 | 115.0 | 121.0 | In-handler timer on warm isolate: per-request `WebAssembly.Instance` + `go.run` + D1 search (`mod` cached) |
| Warm `GET /api/search` `Server-Timing: fx` | 23 | 40.0 | 42.0 | In-handler D1 `fx_rates` read + FX snapshot validation |
| Warm `GET /api/search` `Server-Timing: total` | 23 | 155.0 | 162.0 | Combined server-side `/api/search` handler duration (`search` + `fx`) |
| Warm `GET /api/search` RTT | 23 | 193.9 | 210.9 | Full client-to-`TPE` HTTPS round-trip on warm isolate |

#### Reproducing production / staging measurements

1. **Warm per-request latency (30 samples, discard 1st; space requests ≥600 ms to stay under the `20 req / 10s` WAF rate limit):**
   ```sh
   curl -sS -o /dev/null 'https://taiwanhaul.com/api/search?q=pineapple&locale=en&market=SG'
   for i in $(seq 1 30); do
     sleep 0.6
     curl -sS -D - -o /dev/null -w 'code=%{http_code} ttfb=%{time_starttransfer} total=%{time_total}\n' \
       'https://taiwanhaul.com/api/search?q=pineapple&locale=en&market=SG' \
       | grep -iE '^(server-timing:|code=)'
   done
   ```
2. **First-search vs warm isolate separation:** in Cloudflare Workers Observability Logs, filter `event == "api_search"` and compare `searchMs` / `totalMs` percentiles (nearest-rank p50/p95) for `coldStart == true` (first `/api/search` in isolate: includes `loadModule()`) vs `coldStart == false` (warm isolate: per-request `WebAssembly.Instance` + `go.run` + D1). Note that true Worker isolate cold-start time prior to handler entry must be read from Cloudflare platform/edge RTT metrics rather than in-handler `searchMs`.

### Product Index writes

The local Go admin CLI sends versioned SQL migrations to `apps/admin-api` over mTLS; the Admin Worker runs each new migration once against D1. There is no bulk `/seed` route: curated brand Products, Variants, and initial Offers are inserted via versioned Admin SQL migrations, and the Collector refreshes their Prices and availability daily ([ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md)). The Search UI calls `/api/search`; the Search API reads the index through the web Worker's `DB` binding.

### Analytics and WebMCP

`track(name, props)` in `apps/web/src/Lib/analytics.ts` calls registered sinks and dispatches `taiwanhaul:track`; no vendor is wired. Events contain coarse properties, never raw search text or contact-form content.

Where `navigator.modelContext` is available, `apps/web/src/Hook/useWebMcp.ts` registers `search_taiwan_products`, `list_featured_products`, `set_preferences`, and `open_contact_form`. These tools reuse UI behavior and never submit on a visitor's behalf. Unsupported browsers are unaffected; `apps/web/public/llms.txt` describes the tools.

### Contact form backend

The Contact CTA opens a native `<dialog>` and POSTs JSON to `POST /api/contact`. `apps/web/worker/index.ts`, `apps/web/worker/router.ts`, and `apps/web/worker/handle-contact.ts` handle the route; the Worker and client share `validateContact()` from `apps/web/src/Lib/contact.ts`. A honeypot field is also used.

1. **Origin:** accept `https://taiwanhaul.com`, `https://www.taiwanhaul.com`, their HTTP variants, `https://*.workers.dev`, and HTTP localhost/127.0.0.1 on any port. A missing or other Origin returns `400 {"error":"server"}`.
2. **Request shape:** non-JSON content type returns `415`; a body over 10 KB returns `413`; malformed JSON returns `400` with empty `fields`.
3. **Validation:** shared validation failures return `400 {"ok":false,"error":"validation","fields":{...}}` using the same field codes as the client.
4. **Honeypot:** a filled `website` field returns `200 {"ok":true}` without Turnstile verification or email.
5. **Turnstile:** verify `turnstileToken` server-side through `siteverify` using `TURNSTILE_SECRET`. The endpoint fails closed: verification failure returns `403 {"error":"captcha"}`; missing secret or a broken `siteverify` call returns `500 {"error":"server"}`. No email is sent.
6. **Email:** on success, build an RFC 5322 message with CRLF headers, a base64 `text/plain` body, and an RFC 2047 encoded Subject; send through the `SEND_EMAIL` binding. `From` is `CONTACT_FROM`, `To` is the `CONTACT_TO` secret, and `Reply-To` is the visitor's email. Check header values for CR/LF to prevent header injection. `CONTACT_TO` is never in the repo; the destination address exists only as a Worker secret.

### Country flags

Language and country selectors use emoji flags. Windows may show 🇸🇬 as `SG`; `apps/web/src/Lib/flags.ts` detects that case and registers a self-hosted flag-only font (`apps/web/public/assets/fonts/TwemojiCountryFlags.woff2`, about 78 KB). `unicode-range` limits it to flags, and platforms with native flags do not download it. The detection logic is adapted from [country-flag-emoji-polyfill](https://github.com/talkjs/country-flag-emoji-polyfill) (MIT). The artwork is Twemoji, CC-BY 4.0; attribution is in `apps/web/public/assets/fonts/LICENSE-TwemojiCountryFlags.md`.

Tests are in `apps/web/tests/*.test.ts` and run with Bun. GitHub Actions installs with `bun install --frozen-lockfile` and runs workspace scripts before deployment.

```mermaid
flowchart LR
  Visitor --> HTML["React + TypeScript SPA<br/>index.html"]
  HTML --> Vite["Vite build<br/>Tailwind CSS v4"]
  Vite --> Dist["Static assets<br/>dist/"]
  Dist --> Search["Search UI<br/>GET /api/search"]
  Search --> API["Search API<br/>Go / Workers"]
  HTML --> WebMCP["Optional WebMCP<br/>apps/web/src/Hook/useWebMcp.ts"]
  HTML -->|POST /api/contact| Worker["Contact Worker<br/>apps/web/worker/"]
  Worker -->|shared validation| Contact["apps/web/src/Lib/contact.ts"]
  Worker --> Email["Email binding"]
  AdminCLI["Local Go admin CLI"] -->|mTLS migrate| Admin["Admin Worker<br/>apps/admin-api"]
  Admin -->|write| D1[("Product Index<br/>Cloudflare D1")]
```

The Admin Worker provides the Product Index write path. The Search API is a Go/WASM program compiled to `apps/search-api/build/` and bundled into the web Worker: the Worker serves `/api/search` in-process and reads the environment's private D1 database through its own `DB` binding. There is no separate Search API Worker, no service binding and no public Search API hostname. `bun run build` builds the Go module before the web Worker. No CORS is needed.

## Target Architecture

Search should read a pre-built private Product Index through a Search API; it does not start live collection from external sites. Curated Products, Variants, and initial Offers are inserted through the mTLS Admin CLI, and a daily Collector (`taiwanhaul-crawler`, user agent `TaiwanhaulDotComBot`, plain `fetch` only) refreshes Prices and availability for those allowlisted Offers on eligible brand-run shops ([ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md)). Platforms are not collected. Cloudflare D1 is the index store. Unmet Demand remains deferred.

```mermaid
flowchart LR
  Visitor --> SPA["React + TypeScript SPA<br/>static assets"]
  SPA -->|"/api/search, in-process"| API["Search API<br/>Go/WASM inside web Worker"]
  API -->|read only, #15| Index[("Private Product Index<br/>Cloudflare D1")]
  Index --> API
  API --> SPA
  CLI["Local Go admin CLI"] -->|mTLS versioned SQL migrations| Admin["Admin Worker<br/>apps/admin-api"]
  Admin -->|curated allowlist| Index
  Bot["Collector<br/>taiwanhaul-crawler, daily Cron"] -->|"plain fetch, ≤5 loads/shop/day"| Shops["Eligible brand shops"]
  Bot -->|refreshed Prices & availability| Index
```

The index contains approved Products and Offers, not a full public dataset. Search responses are limited to the results needed by the SPA; a private index does not prevent public API responses from being collected by others.


## Decisions

| Decision | Status | Notes |
|---|---|---|
| Use Bun for package management and tests, Vite for the React + TypeScript SPA, and Tailwind CSS v4 as a package. | Confirmed (2026-10-29) | Build uses `@cloudflare/vite-plugin` and outputs to `dist/`. |
| No SSR; deploy a React + TypeScript SPA as static assets with Workers. | Confirmed | See [ADR 0002](adr/0002-spa-without-ssr.md). |
| Search reads a pre-built private Product Index; a Visitor search never triggers live external-site collection. | Confirmed | See [ADR 0001](adr/0001-search-reads-prebuilt-index.md). |
| Keep Product Index collection and Visitor search as separate workflows. | Confirmed | Product curation is separate from visitor search. |
| ~~Product data is hand-curated; automated collection from Platforms is prohibited by their terms.~~ | Superseded (2026-11-19) | Replaced by daily collection from eligible brand-run shops with human approval; Platforms are not collected. See [ADR 0004](adr/0004-daily-collection-from-brand-shops.md). |
| Prefer Python for product cleanup and ETL if future permitted workflows require it. | Confirmed | Language preference, not a decision about where a job runs. |
| Use TanStack Router, Query, and/or Form where useful. | Proposed | Adopt each only if the application needs it. |
| Use Cloudflare D1 for the private Product Index. | Confirmed (2026-10-30) | Separate staging and production databases; the Admin Worker handles writes, and the Search API handles reads. |
| Run a Search API on Cloudflare Workers. | Confirmed | Go/WASM bundled into the web Worker (`taiwanhaul`, `taiwanhaul-staging`); no separate Search Worker or service binding. Decided 2026-11-13 to reduce Workers and public URLs. |
| Implement the Search API in Go (`syumai/workers-go`). | Confirmed | Go 1.27.3 with workers-go v0.36.0. |
| Use Terraform for infrastructure. | Deferred | Revisit after the Go Search API experiment. |
| ~~Run collection as a Cloudflare Worker on a daily Cron Trigger with human approval (`taiwanhaul-crawler`).~~ | Superseded (2026-12-14) | Replaced by automated daily refresh for pre-curated allowlisted Offers using plain `fetch` only (no Browser Run or Access approval page). See [ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md). |
| Run daily Collector (`taiwanhaul-crawler`) over pre-curated allowlisted brand Offers via plain `fetch`. | Confirmed (2026-12-14) | Products/Variants curated via mTLS Admin SQL migrations; parse errors never mark sold-out or refresh `checked_on`. See [ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md). |
| Use zero-result Unmet Demand to inform Product Index update priority. | Proposed | Storage location and operational policy are open. |

The related Product Spec is the source for product behavior and scope; the ADRs capture the accepted architecture decisions. Proposed items are not commitments to implement them as written.

## Open Decisions

- **TanStack packages:** Which of Router, Query, and Form are justified by actual SPA needs?
- **Product Index storage:** Cloudflare D1 is used for the private index.
- **Unmet Demand storage:** Where should zero-result Query, Locale, Market, and timestamp be stored? Retention is decided: raw Queries 90 days, then aggregate counts only. No storage exists yet. This is the sole documented exception to the current rule against sending raw search text to analytics. A privacy notice must be published before recording starts (see [privacy research](research/privacy-notice.md)).



## Terminology

The Search UI uses the generated Search API response types (`packages/shared/types.gen.ts`): Product, Variant, Offer, Merchant, Platform, and `searchTerms`. The API returns one result per Variant; the UI displays each Offer with its Outbound Link and applies the same freshness rule in the WebMCP response.

Use the capitalized terms in [CONTEXT.md](../CONTEXT.md): Product, Variant, Platform, Merchant, Offer, Product Index, Product Merge, Price, Fresh Price, Local Estimate, Query, Chinese Search Term, Best Match, External Search Link, Outbound Link, Unmet Demand, Discovery Content, Delivery Inquiry, Locale, Market, and Visitor.

## Data Privacy

- The full Product Index must remain private and must not be published as a complete dataset.
- The public sample catalog is used for homepage Discovery only. Search responses come from the private Product Index and can still be scraped.
- Current analytics explicitly avoids raw search text. The proposed Unmet Demand record is the narrow exception: store only raw Query, Locale, Market, and timestamp for zero-result searches; no IP address or identifying data; scrub emails and phone numbers; fixed retention.
- The Contact form and Turnstile process personal data; Workers observability logs are enabled (`apps/web/wrangler.json`). The privacy notice is at [`privacy.html`](../apps/web/privacy.html).

## Constraints / Risks

- Platforms' terms restrict automated access (momo and Coupang explicitly), so only eligible brand-run shops are collected. A shop can remove itself at any time through its terms or `robots.txt`.
- A private database does not prevent collection of Product data returned by a public API.
- Go on Cloudflare Workers has local `workerd` and warm production (`TPE` edge) baselines (see [Go/WASM latency benchmark](#gowasm-latency-benchmark)); production cold-isolate (`coldStart == true`) latency still requires reading Workers Observability Logs after isolate eviction.
- The Product Index cannot guarantee coverage of every Taiwanese e-commerce Product.

## Future Experiments

The Go Search API lives in [`apps/search-api/`](../apps/search-api/). Its OpenAPI 3.1 contract is [`packages/shared/openapi.yaml`](../packages/shared/openapi.yaml); `bun run gen` regenerates the Go types/server interface and TypeScript types. The web Search UI calls it through `/api/search`.

### Adapter Authoring — Exploratory

Shop readers live in the Collector (`apps/crawler`). The first reader handles Shopline product/list pages (糖村, 維格餅家) using plain `fetch` only; shops requiring JavaScript rendering are out of scope ([ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md)). Do not add a Platform reader.

## Future work

- Broaden Chinese Search Term coverage across supported languages.
- Price comparison across Offers.
- Analytics sink (GA and/or a Grafana-backed collector).
- Prerendered/locale-prefixed pages (`/zh-tw/`) for performance and SEO.
- Real product imagery and a maintainer avatar in the footer.
