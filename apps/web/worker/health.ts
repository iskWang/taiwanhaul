// Release health check: verifies deployed git SHA, D1 connectivity, and FX snapshot freshness.
// Distinguishes D1 failure (503 unhealthy) from FX stale/missing/invalid (200 degraded; Product Spec rule 23).
import { checkFxFreshness, type FxEnv } from './fx.ts';

export type HealthEnv = FxEnv & { GIT_SHA?: string };

export type HealthStatus = 'ok' | 'degraded' | 'unhealthy';

export type HealthResponse = {
  status: HealthStatus;
  sha: string;
  checks: {
    d1: 'ok' | 'error';
    fx: 'ok' | 'stale' | 'missing' | 'invalid' | 'unknown';
  };
  fxDate: string | null;
  fxAgeSeconds: number | null;
};

export function resolveBuildSha(env: { GIT_SHA?: string }): string {
  const fromEnv = env.GIT_SHA?.trim();
  if (fromEnv) return fromEnv;
  if (typeof __GIT_SHA__ === 'string' && __GIT_SHA__.trim()) return __GIT_SHA__.trim();
  return 'unknown';
}

export async function handleHealth(env: HealthEnv, nowSec = Math.floor(Date.now() / 1000)): Promise<Response> {
  const sha = resolveBuildSha(env);
  try {
    await env.DB.prepare('SELECT 1').first();
  } catch {
    const body: HealthResponse = {
      status: 'unhealthy',
      sha,
      checks: { d1: 'error', fx: 'unknown' },
      fxDate: null,
      fxAgeSeconds: null,
    };
    return new Response(JSON.stringify(body), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const fx = await checkFxFreshness(env, nowSec);
  if (fx.status === 'd1_error') {
    const body: HealthResponse = {
      status: 'unhealthy',
      sha,
      checks: { d1: 'error', fx: 'unknown' },
      fxDate: null,
      fxAgeSeconds: null,
    };
    return new Response(JSON.stringify(body), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  const body: HealthResponse = {
    status: fx.status === 'ok' ? 'ok' : 'degraded',
    sha,
    checks: { d1: 'ok', fx: fx.status },
    fxDate: fx.fxDate,
    fxAgeSeconds: fx.ageSeconds,
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
