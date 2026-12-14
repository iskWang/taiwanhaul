# TaiwanHaul MVP Product Spec v1.0

## Vision & Non-goals

TaiwanHaul helps Visitors in Southeast Asian Markets discover Taiwanese Products in their own Locale, understand what is worth buying or bringing home, and find the Taiwanese Merchants that sell them. It is a multilingual Product search and discovery site, not a transaction platform. TaiwanHaul does not handle orders, checkout, payment, or logistics.

The MVP aims to make it easier to search across languages and reach a Merchant. The Product Index is a private, curated data asset; the full index must not be published.

## Target Markets & Locales

Markets and display Locales are independent:

| Market | Code | Supported Locales |
|---|---|---|
| Singapore | SG | en, zh-TW, zh-CN, th, vi, ms, fil |
| Malaysia | MY | en, zh-TW, zh-CN, th, vi, ms, fil |
| Thailand | TH | en, zh-TW, zh-CN, th, vi, ms, fil |
| Vietnam | VN | en, zh-TW, zh-CN, th, vi, ms, fil |
| Philippines | PH | en, zh-TW, zh-CN, th, vi, ms, fil |

The Visitor's Market determines the currency used for a Local Estimate; Locale does not. Taiwan (TW) is also present in the current implementation's market list, but it is not one of the MVP Target Markets.

## Core User Journey

1. A Visitor opens the site and selects a Locale and Market.
2. The Visitor enters a free-text Query in their Locale.
3. TaiwanHaul suggests a Chinese Search Term that the Visitor can copy or correct.
4. TaiwanHaul searches the private, pre-built Product Index and orders matching Products by Best Match.
5. The Visitor reviews Product identity, Variant, source, and any eligible Fresh Price and Local Estimate.
6. The Visitor expands a Product to compare its Offers and follows an Outbound Link to a Merchant.
7. If no Product matches, TaiwanHaul offers External Search Links (where any Platform qualifies) and records Unmet Demand without identifying data.
8. The Visitor can use Contact to send a Delivery Inquiry; this is handled by a person, not an order flow.

This is the target journey. Current implementation gaps are listed in Functional Requirements.

## Functional Requirements

Status describes the verified repository implementation, not the target behavior.

**Interim copy describes current state.** The footer disclaimer, the Terms page and the Privacy Notice describe what the site does today, not the target in rules 14, 19 and 22: Product and price data currently comes from merchant pages on e-commerce platforms, and the Collector of [ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md) is not running. Switch that copy to the rule 22 wording when the first curated brand-shop Offers go live.

| ID | MVP P0 requirement | Status | Requirement |
|---|---|---|---|
| P0-1 | Multilingual free-text Product search | Partly implemented | Accept a free-text Query in supported Locales and search the Product Index. The web app calls `/api/search`, served by the Search API bundled into the production and staging Workers (#24). As of 2026-11-26, production returns curated Product data whose Offers link to Platform merchant pages (the Collector is not running) and staging returns fixture data. |
| P0-2 | Search intent / Chinese Search Term | Partly implemented | Suggest a Chinese Search Term that the Visitor can copy or correct. Search API dictionary terms and Product aliases form the Chinese Search Terms; the UI displays them, but does not provide a copy or correction flow. |
| P0-3 | Best Match ranking | Partly implemented | Default order ranks brand, name, model, Variant, cross-language aliases, and category relevance. Search API matches these fields and orders exact matches, then direct matches, then by Product and Variant IDs; it does not rank by a relevance score or Price. |
| P0-4 | Product-first results | Implemented | Results represent Products rather than Platform listings. Search API returns one Product result per Variant, with that Variant's Offers. |
| P0-5 | Product identity, Variant, and source | Implemented | A result should show enough identity and Variant detail to distinguish Products, plus its source. Search cards show Product brand, name, model, Variant, Offer Merchant, Price when fresh, and Outbound Link; the name beside a Price is the Merchant's, and the card does not render the Platform name. |
| P0-6 | Conservative Product Merge and Merchant grouping | Partly implemented | Merge only Offers confirmed to be the same Product and Variant; uncertain matches stay separate. Search API groups Offers by Variant ID but does not verify identity or merge separate Products. |
| P0-7 | Expandable Offers | Partly implemented | Product cards expand to show Merchants' Offers and their details. Search cards display each Offer inline; they do not expand or collapse. |
| P0-8 | Outbound Links | Implemented | Each Offer links to its Merchant's Product page. Search cards link each Offer to its `outboundLink`. |
| P0-9 | Freshness and Price reliability | Implemented | Show an Offer Price and its checked date when amount and checked date are present and age is 0–30 whole Asia/Taipei days; otherwise hide it and link to the Merchant. Never imply that a Price is live or attribute it to a Platform. Local Estimates are computed by the web Worker from the daily FX fetch (rule 23) and are hidden when FX is unavailable or incomplete. |
| P0-10 | Zero-result fallback and External Search Links | Partly implemented | On no results, show External Search Links for Chinese Search Terms, for qualifying Platforms only (rule 8), plus the Chinese Search Term and Contact. If no Platform qualifies at that moment, the fallback is the Chinese Search Term plus Contact. External Search Links never carry a Price. Search UI displays API Search Terms and always shows static External Search Links; the Contact CTA is on the homepage, while per-Platform eligibility is not dynamically checked. |
| P0-11 | Unmet Demand recording | Not started | For zero-result Queries only, record raw Query, Locale, Market, and timestamp, without IP or identifying data. Repo code does not currently record raw Queries. |
| P0-12 | Mobile-friendly search journey | Implemented | Keep the search and Contact experience usable on mobile. The current site is responsive. |
| P0-13 | Contact entry point | Implemented | Keep Contact as the Delivery Inquiry entry point. Topics (`CONTACT_TOPICS` in `apps/web/src/Lib/contact.ts`): `delivery` (Delivery Inquiry, default), `product_suggestion`, `partnership`, `other`; `general` was dropped because it overlaps `other`. The list was chosen by the agent under the operator's delegation (2026-10-28) and may be revised. |

Unmet Demand is the single documented exception to the analytics rule against sending raw search text. The web app calls `/api/search` with the Query in the URL; application code does not persist raw Queries, though enabled Worker observability may log that request URL.

A privacy notice is published at `/privacy` in every supported Locale (last updated 2026-11-22). It states that Unmet Demand is not recorded today and must be updated before recording starts (rule 18). Research, per-Market requirements and the draft are in [docs/research/privacy-notice.md](research/privacy-notice.md).

## Product Rules

1. A Visitor may enter any free-text Query; search is not limited to curated picks.
2. Search results are Product-first, not Platform-first.
3. Best Match is the default ordering and should consider brand, name, model, Variant, cross-language aliases, and category relevance.
4. Product Merge is permitted only for reliably identical Products and Variants. When uncertain, keep results separate.
5. Different sizes, capacities, models, flavors, and pack counts are distinct Variants and must not be merged as one Product.
6. A Product card can group multiple Offers and expand to show each Merchant and its buying details.
7. A Visitor can follow an Outbound Link to the Merchant's own Product page. Known broken links must not be presented as valid buying routes.
8. External Search Links should remain available whether TaiwanHaul has matching Products or not. A Platform qualifies when its public search URL works for the Chinese Search Term, returns relevant results, and its terms do not prohibit linking. Links are plain links only: no framing, no Platform logos or trademarks, no implied endorsement or partnership. Initial Platforms: Shopee, momo, PChome 24h, Yahoo購物中心. 博客來 and Coupang wait until their search URLs are confirmed to work. Evidence: [docs/research/external-search-links.md](research/external-search-links.md).
9. Show a Price only when it is reliable, verifiable, and a Fresh Price; never imply that it is live. Otherwise hide the Price and explain that it is unavailable or should be checked on the Merchant site.
10. Show a Price with its last-checked date when its amount and checked date are present and its age is 0–30 whole days by Asia/Taipei date. Otherwise hide it and link to the Merchant site. Always show the TWD Price beside a Local Estimate; label the Local Estimate as approximate and include its FX date.
11. Identify the source of Product information and buying links.
12. Keep the complete Product Index private; do not publish it as a full public data set.
13. Contact is retained as the entry point for a Delivery Inquiry. It is handled by a person and does not create an order or provide a full proxy-purchase flow. Topics are `delivery` (default), `product_suggestion`, `partnership`, `other` (agent-chosen under operator delegation; revisable).
14. Only a brand's own official online shop is an in-scope Merchant. Platforms and their sellers are not Merchants; they appear only through External Search Links (rule 8). A shop that ships only within Taiwan is in scope, and its Offers state the shipping scope. Which shops the Collector may read is decided by [ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md) (inheriting eligibility and terms rules from [ADR 0004](adr/0004-daily-collection-from-brand-shops.md)). This is the target; until the Collector runs, the Product Index still holds Offers taken from Platform merchant pages (see the interim copy note above).
15. Record Unmet Demand only for zero-result Queries, with raw Query, Locale, Market, and timestamp; do not record IP addresses or identifying data. Scrub email addresses and phone numbers before storage and keep raw Queries only for a fixed retention period. This is the sole exception to the rule against sending raw search text to analytics.
16. The homepage's existing “Cheaper in Taiwan” section keeps its Products but drops all Prices and savings percentages, and merges into Discovery Content. Price comparison stays deferred.
17. “Taiwan must-buy”, “Recommended by Taiwanese” and the former “Cheaper in Taiwan” Products merge into one Discovery Content section (P1, not an MVP launch condition). It carries a visible “for reference only” disclaimer.
18. Publish a privacy notice, in every supported Locale, before launch and before Unmet Demand recording starts. It covers Contact, Turnstile, Workers logs, Unmet Demand and stored preferences.
19. Products, Variants, and allowlisted brand-shop Offers are curated by an operator via versioned Admin SQL migrations; the Collector refreshes Prices and availability daily for those allowlisted Offers ([ADR 0005](adr/0005-automated-refresh-for-curated-brand-offers.md)). The Collector never publishes uncurated Products or Variants.
20. Hide an Offer at once when the Collector confirms its page is missing (HTTP 404) or sold out. On a parse failure, unreadable Price, or unknown inventory, do not hide the Offer and do not refresh `checked_on`; let rule 10 hide stale Prices after 30 days. Never attach an Offer for a different Variant than its Product.
21. An Offer may be stored without a Price; then `amount` and `checked_on` are null. `checked_on` is the Asia/Taipei date on which the Collector last read a valid Price for that exact allowlisted Variant while in stock. When the Collector reads a valid Price, it updates `amount` and moves `checked_on` to that date; rule 10 still hides any Price older than 30 days.
22. Publish a Terms page and a footer disclaimer in every supported Locale. Once the Collector runs, the disclaimer says that Products and Prices are collected automatically from brands' official sites, may be wrong or out of date, should be checked on the brand's site, and that TaiwanHaul is not affiliated with these brands. The Terms page names the Collector, its user agent (`TaiwanhaulDotComBot/1.0`), and how a site opts out with `robots.txt`. Today both exist in all seven Locales with interim wording. The footer disclaimer says data comes from public pages on e-commerce platforms and brands' sites, may be wrong or out of date, and that TaiwanHaul is not affiliated with these brands or platforms; it does not mention collection. The Terms page says data comes from merchant pages on e-commerce platforms, that daily collection from brands' official sites is planned but not running, and that TaiwanHaul is not affiliated with these brands or platforms.
23. The web Worker refreshes ExchangeRate-API open-access rates daily at 01:00 UTC and stores the validated snapshot in D1 (`fx_rates`). Search converts priced Offers from that snapshot without waiting for the provider or exposing the rate table. If the snapshot is missing, invalid, or was fetched more than 48 hours ago, show the TWD Price without a Local Estimate. Show the FX date with each estimate, and link `Rates By Exchange Rate API` in the footer and on the Terms page.

## Discovery Content (P1)

“Taiwan must-buy”, “Recommended by Taiwanese” and the Products from “Cheaper in Taiwan” merge into one Discovery Content section: curated homepage picks that do not depend on a Query. It shows no Prices or savings, carries a “for reference only” disclaimer, and is not required for MVP launch.

## Deferred / Out of Scope

- Price sorting, price comparison, and any lowest-price or cross-Platform price summary.
- Real-time stock availability.
- Cross-Platform ratings and reviews.
- Visitor accounts, favorites, and Price alerts.
- Shopping cart, checkout, payments, and logistics.
- Conversational AI shopping assistant.
- Merchant self-service Product listings.
- Full-scale Product encyclopedia.
- Advanced category, Merchant, or Price filters.
- Platform Offers and third-party Merchants; Platforms appear only through External Search Links.
- Discovery Content as an MVP launch requirement.
- Live external-site crawling in response to a Visitor's Query; search reads a pre-built index.

## Acceptance Criteria

The Gherkin below is an acceptance description only; it does not imply automated tests exist. These are target behaviors, not claims about current implementation.

### Scenario: Search in a non-Chinese Locale
Given a Visitor selects English, Thai, or Vietnamese as the Locale
When the Visitor searches for a Product using a Query in that Locale
Then matching Products are shown when present in the Product Index
And a relevant Chinese Search Term is offered

### Scenario: Exact match ranks ahead of a broad match
Given the Product Index contains an exact Product match and broader related Products
When the Visitor searches for the exact Product
Then the exact match appears before the broader related Products in Best Match order

### Scenario: Merge the same Product and Variant across Merchants
Given multiple Offers are verified to represent the same Product and Variant
When search results are prepared
Then those Offers appear under one Product

### Scenario: Keep different Variants separate
Given two Products share a brand but differ in size, capacity, model, flavor, or pack count
When the Visitor searches for them
Then they remain separate Products

### Scenario: Do not force an uncertain Product Merge
Given Product identity or Variant information is insufficient to verify a match
When results are prepared
Then the Offers remain separate rather than being merged

### Scenario: Expand a Product to view Offers
Given a Product has Offers from multiple in-scope Merchants
When the Visitor expands its Product card
Then each Offer shows its Merchant and relevant buying details

### Scenario: Hide a missing or stale Price
Given an Offer has no Price, no last-checked date, or its checked date is over 30 whole Asia/Taipei days old
When the Product is displayed
Then the Price is hidden and the Visitor is told to check the Merchant site

### Scenario: Zero-result fallback
Given a Query returns no Products
When the results page is shown
Then External Search Links are offered for the Chinese Search Term for every qualifying Platform
And the Chinese Search Term and the Contact entry point are shown
And Unmet Demand is recorded with Query, Locale, Market, and timestamp only

### Scenario: Zero-result fallback with no qualifying Platform
Given a Query returns no Products
And no Platform currently qualifies for External Search Links
When the results page is shown
Then no External Search Links are shown
And the Chinese Search Term and the Contact entry point are shown

### Scenario: Correct a Chinese Search Term
Given TaiwanHaul suggests a Chinese Search Term for a Query
When the Visitor copies or edits the suggested term
Then the Visitor can copy the corrected term
And, if any Platform qualifies, use it for that Platform's External Search Link

### Scenario: Hide an Offer confirmed missing or sold out
Given the Collector confirms an allowlisted Offer's page returns HTTP 404 or is sold out
When the Offer would be displayed
Then the Offer is hidden and no Outbound Link to it is shown

### Scenario: Parse failure does not falsely hide an Offer or refresh its Price date
Given the Collector encounters a parse error, unreadable Price, or unknown inventory on an allowlisted Offer
When the run completes
Then the Offer keeps its previous visibility, Price, and checked_on date
And the 30-day Fresh Price rule hides the Price once it ages out

### Scenario: Search service error
Given the search service fails or cannot return results
When the Visitor submits a Query
Then the page shows a clear error state
And does not present the failure as a successful zero-result search

### Scenario: Complete the journey on mobile
Given a Visitor is using a mobile device
When the Visitor searches, reviews a Product, and follows an available Outbound Link
Then the Visitor can complete those steps in the responsive interface

## Metrics

Establish a baseline only; no KPI targets are set.

- Search result coverage.
- Product-to-Merchant click-through rate.
- External Search fallback usage.
- Zero-result search demand.
- Query reformulation rate.
- Incorrect Product Merge rate.
- Broken Outbound Link rate.

## Open Product Decisions

- Re-check each Platform's terms before launch: only Shopee explicitly welcomes links; for momo, PChome and Yahoo no linking clause was found either way (UNKNOWN). 博客來 and Coupang search URLs returned 403 to our check.
- Privacy notice: published 2026-11-22 in all seven Locales (controller Josh Wang, contact contact@taiwanhaul.com). Retention is approved by the operator but not legally reviewed (Unmet Demand 90 days then counts only; contact emails 12 months after resolution; Workers logs at plan default). The Email Routing rule for contact@ is enabled. Remaining: legal review and review of the translations. See section 7 of [docs/research/privacy-notice.md](research/privacy-notice.md).

## Related Documents

- [Project glossary](../CONTEXT.md)
- [Architecture](architecture.md)
- [ADR 0001: Search reads a pre-built index](adr/0001-search-reads-prebuilt-index.md)
- [ADR 0002: SPA without SSR](adr/0002-spa-without-ssr.md)
- [ADR 0004: Daily Price collection from brand-run shops (superseded)](adr/0004-daily-collection-from-brand-shops.md)
- [ADR 0005: Automated daily Price refresh for curated brand-shop Offers](adr/0005-automated-refresh-for-curated-brand-offers.md)
