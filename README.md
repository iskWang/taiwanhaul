# TaiwanHaul

A curated guide to Taiwanese products for Visitors in Southeast Asia. Products and prices currently come from merchant pages on e-commerce platforms. The target design curates brand-shop Products via mTLS Admin SQL migrations and refreshes their Prices daily with `TaiwanhaulDotComBot` (plain `fetch`, no daily human approval); it is not running yet. See [ADR 0005](docs/adr/0005-automated-refresh-for-curated-brand-offers.md).

## Architecture

```mermaid
graph TD
  Visitor --> Web["apps/web · React + Vite + Cloudflare Worker"]
  Web -->|"/api/contact"| Contact["Contact endpoint"]
  Contact --> Email["Email binding"]
  Web -->|"/api/search"| SearchAPI["Go Search API"]
  SearchAPI --> D1[("Private Product Index")]
  Trailer["apps/trailer · Remotion"]
```

## Search data flow

```mermaid
flowchart LR
  Admin["mTLS Admin CLI"] -->|"curated allowlist migrations"| Index["Private Product Index"]
  Bot["TaiwanhaulDotComBot · daily"] -->|"refreshed Prices & availability"| Index
  Visitor -->|"query, locale, market"| Browser["React SPA"]
  Browser -->|"/api/search"| SearchAPI["Go Search API"]
  SearchAPI -->|"matching Products and Offers"| Browser
  SearchAPI --> Index
```

## Monorepo

- `apps/web` — deployed website and contact Worker.
- `apps/search-api` — Go Workers API called by the web search UI.
- `apps/trailer` — standalone Remotion trailer.
- `docs/` — architecture, product rules, and infrastructure notes.

Install with `bun install`. Run `bun run test`, `bun run typecheck`, or `bun run build` from the repository root. See [docs](docs/README.md) for detailed project notes.
