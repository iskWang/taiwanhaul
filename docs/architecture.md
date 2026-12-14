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
- Go on Cloudflare Workers has not been evaluated in production; the PoC's production cold start was not measured.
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
