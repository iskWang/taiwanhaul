---
status: accepted
---

# Automated daily Price refresh for curated brand-shop Offers

TaiwanHaul curates Products, Variants, and initial Offers manually through the existing mTLS Admin CLI versioned SQL migrations, and runs a daily Collector (`taiwanhaul-crawler`, user agent `TaiwanhaulDotComBot/1.0 (+https://taiwanhaul.com/terms)`) solely to refresh Prices and availability for those pre-curated allowlisted Offers on eligible brand-run official shops. This supersedes [ADR 0004](0004-daily-collection-from-brand-shops.md) by dropping Cloudflare Browser Run, daily digest emails, one-time approval links, and the Cloudflare Access approval page. [ADR 0001](0001-search-reads-prebuilt-index.md) still holds: a Visitor's search never triggers external-site collection.

## Context

ADR 0004 required a person to open brand pages and approve every new Offer and Price change via daily digest emails and a Cloudflare Access approval service. That design creates ongoing daily operational overhead and extra Cloudflare resources (Browser Run, Access application, email digest) that conflict with TaiwanHaul's goal of low-maintenance independent operation. Because new Products and Variants are added deliberately by an operator rather than discovered automatically, the Collector only needs to keep existing allowlisted Offers fresh and hide confirmed unavailable Offers.

## Considered Options

- **Keep ADR 0004's human-in-the-loop approval flow and Browser Run.** Rejected: adds daily manual review work and extra Cloudflare resources for little benefit on a small curated index.
- **Static hand-entered sample Prices with no Collector.** Rejected: Prices age out after 30 days under the Fresh Price rule, leaving the live site without recurring Price freshness.
- **Curate Products via Admin SQL migrations; automate daily refresh for allowlisted plain-HTML brand shops (Chosen).** Keeps curation intentional while automating recurring Price freshness with zero daily human operations.

## Decision

### Shop eligibility and politeness (inherited from ADR 0004)

All shop-eligibility and politeness rules from [ADR 0004](0004-daily-collection-from-brand-shops.md) remain in force and are recorded in the private admin manual (`docs/admin.private.md`) when a shop is added:

1. The Merchant must be the brand's own official online shop (Taiwan-only shipping is in scope and shown on the Offer). Platforms (Shopee, momo, PChome, Yahoo, Coupang) are never collected; they appear only as External Search Links.
2. The shop's terms must contain no clause restricting automated access or the use, copying, or quoting of site data. Disqualified shops are skipped rather than contacted. A shop with no terms page counts as not restricting.
3. `robots.txt` is checked on every run and must not disallow the product pages for `TaiwanhaulDotComBot`. In `Content-Signal`, `search=no` skips the shop.
4. At most 5 page loads per shop per day (plus one `robots.txt` fetch), at least 5 seconds apart (or longer per `Crawl-delay`). The Collector stops reading a shop on `robots.txt` disallow, HTTP 403/429 on two consecutive days, or a challenge/CAPTCHA page.

Initial candidate shops (both on Shopline, terms checked 2026-11-19): 糖村 (`sugar.com.tw`) and 維格餅家 (`vigorkobo.com`).

### Curation and refresh boundary

- **Curation path:** Initial and newly added brand Merchants, Products, Variants, and allowlisted Offers are inserted via versioned SQL migrations through the existing `apps/admin-api` mTLS path (there is no bulk `/seed` route).
- **Collector scope:** `taiwanhaul-crawler` runs on a daily Cron Trigger using plain `fetch` only (no Browser Run). It only reads pages for existing allowlisted Offers and never publishes unknown Products or Variants.
- **Price and availability rules:**
  - Confirmed in-stock read with a valid Price: update the Offer's `amount` and move `checked_on` to that Asia/Taipei date, keeping the Offer visible.
  - Confirmed missing page (HTTP 404) or confirmed sold-out state: hide the Offer immediately.
  - Parse failure, unreadable Price, or unknown/unparseable inventory: **do not** mark the Offer as sold out and **do not** refresh `checked_on`. Keep the previous Price and `checked_on` so the 30-day Fresh Price rule ([Product Spec rule 10](../product-spec.md)) hides stale Prices safely without false removals.

## Prerequisites & Consequences

- **Schema, OpenAPI, and Search API migration required before cutover:** Current Search API queries filter `platform_operated = 1` and `INNER JOIN platforms`, `merchants.platform_id` is `NOT NULL`, Offers have no hidden/visibility column, and `scripts/smoke.sh` accepts empty search results (`[]`). Brand direct-shop support, Offer visibility, OpenAPI types, and non-empty post-cutover smoke checks must land before replacing legacy Platform Offers in production.
- **Plain `fetch` verification gate:** `apps/crawler/src/shopline.ts` extracts embedded JSON from HTML without executing JavaScript and currently treats invalid inventory counts as sold out. Before building or deploying `taiwanhaul-crawler`, verify that 糖村 and 維格餅家 return complete Variant/Price/stock data via plain `fetch` and update `shopline.ts` to distinguish unknown inventory from confirmed sold-out. If a shop requires JS rendering, drop that shop rather than introducing Browser Run.
- **Interim copy switch:** Footer disclaimer and Terms page keep their interim wording until the first brand-shop Offers replace legacy Platform Offers in production; switch to the automated brand-shop wording (Product Spec rule 22) at cutover.
- **Accepted trade-off:** Without per-change human approval, a subtle markup change that still parses as a valid number could update a Price until noticed; keeping the index small and allowlisted limits blast radius, and the footer disclaimer states that Prices are machine-collected and must be verified on the brand's site.
