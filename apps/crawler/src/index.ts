// Cloudflare Worker entrypoint for taiwanhaul-crawler (ADR 0005).
// Scheduled cron only; exposes no public HTTP endpoints.
import { refreshAllowlistedOffers, type CrawlerEnv } from './refresh.ts';

type ScheduledContext = { waitUntil(work: Promise<unknown>): void };

export default {
  async fetch(): Promise<Response> {
    return new Response('Not found', { status: 404 });
  },
  scheduled(_controller: unknown, env: CrawlerEnv, ctx: ScheduledContext): void {
    ctx.waitUntil(
      refreshAllowlistedOffers(env).then((summary) => {
        console.log(JSON.stringify({ event: 'crawler_refresh', ...summary }));
      }),
    );
  },
};
