import 'server-only';
import { z } from 'zod';
import { MARVIN_LIMITS, marvinLimitsFromEnv, type EnvLike, type MarvinLimits } from '@/lib/marvin-limits';

export const marvinBodySchema = z.object({
  locale: z.enum(['es', 'en']).default('es'),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(MARVIN_LIMITS.maxMessageChars),
      }),
    )
    .min(1)
    .max(MARVIN_LIMITS.maxMessages)
    .refine((m) => m[0].role === 'user' && m[m.length - 1].role === 'user', 'conversation must start and end with the user')
    .refine((m) => m.reduce((n, x) => n + x.content.length, 0) <= MARVIN_LIMITS.maxTotalChars, 'conversation is too long'),
});

export type LimitReason = 'ip' | 'daily' | 'spend' | 'unavailable';
export type LimitDecision = { ok: true } | { ok: false; reason: LimitReason };

export interface CounterStore {
  /** Increment `key` by `by` and return the new total. Keep the key for `ttlSec`. */
  incr(key: string, by: number, ttlSec: number): Promise<number>;
  decr(key: string, by: number): Promise<void>;
}

const memory = new Map<string, { count: number; exp: number }>();

/** Single-process counters. Only used outside Vercel, when Redis is not set. */
export const memoryCounterStore: CounterStore = {
  async incr(key, by, ttlSec) {
    const now = Date.now();
    const hit = memory.get(key);
    if (!hit || hit.exp <= now) {
      memory.set(key, { count: by, exp: now + ttlSec * 1000 });
      return by;
    }
    hit.count += by;
    return hit.count;
  },
  async decr(key, by) {
    const hit = memory.get(key);
    if (!hit || hit.exp <= Date.now()) return;
    hit.count = Math.max(0, hit.count - by);
  },
};

export function resetMemoryCounters() {
  memory.clear();
}

/**
 * Upstash Redis REST or Vercel KV (same REST API). Either pair works.
 * Returns null when unset or not https, so a bad value cannot leak the token.
 */
export function redisConfig(env: EnvLike = process.env): { url: string; token: string } | null {
  const url = (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || '').trim();
  const token = (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || '').trim();
  if (!url || !token) return null;
  try {
    if (new URL(url).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return { url: url.replace(/\/$/, ''), token };
}

export type GuardMode = 'redis' | 'memory' | 'closed';

/**
 * On Vercel, an in-memory limiter does not hold across serverless instances.
 * Without a shared store the model is not called (fail closed).
 * Locally, a strict in-memory limit keeps development usable.
 */
export function marvinGuardMode(env: EnvLike = process.env): GuardMode {
  if (redisConfig(env)) return 'redis';
  if (env.VERCEL) return 'closed';
  return 'memory';
}

/** Local fallback is tighter than the shared production caps. */
export function resolveMarvinLimits(env: EnvLike = process.env): MarvinLimits {
  const base = marvinLimitsFromEnv(env);
  if (marvinGuardMode(env) !== 'memory') return base;
  return {
    ...base,
    ipPerMinute: Math.min(base.ipPerMinute, 3),
    ipPerDay: Math.min(base.ipPerDay, 10),
    dailyRequests: Math.min(base.dailyRequests, 10),
    dailySpendCents: Math.min(base.dailySpendCents, 50),
  };
}

type PipelineRow = { result?: unknown; error?: string };

export function upstashCounterStore(creds: { url: string; token: string }, fetchImpl: typeof fetch = fetch): CounterStore {
  async function pipeline(commands: string[][]) {
    let res: Response;
    try {
      res = await fetchImpl(`${creds.url}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${creds.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(commands),
        cache: 'no-store',
      });
    } catch {
      throw new Error('redis unreachable');
    }
    if (!res.ok) throw new Error(`redis ${res.status}`);
    const data = (await res.json()) as PipelineRow[];
    if (!Array.isArray(data)) throw new Error('redis bad response');
    return data;
  }

  return {
    async incr(key, by, ttlSec) {
      const data = await pipeline([
        ['INCRBY', key, String(by)],
        ['EXPIRE', key, String(ttlSec)],
      ]);
      if (data[0]?.error || data[1]?.error) throw new Error('redis command failed');
      const n = Number(data[0]?.result);
      if (!Number.isFinite(n)) throw new Error('redis bad counter');
      return n;
    },
    async decr(key, by) {
      const data = await pipeline([['DECRBY', key, String(by)]]);
      if (data[0]?.error) throw new Error('redis command failed');
    },
  };
}

function ipBucket(ip: string) {
  const clean = ip.replace(/[^a-zA-Z0-9:.]/g, '').slice(0, 80) || 'unknown';
  return `marvin:ip:${clean}`;
}

async function rollback(store: CounterStore, key: string, by: number) {
  try {
    await store.decr(key, by);
  } catch {
    // Leave the counter high. Later requests fail closed rather than overspend.
  }
}

/**
 * Counts the visitor first. `chargeSpend` is set only when this request
 * would call the model, so a missing API key does not burn the daily budget.
 */
export async function enforceMarvinLimits(
  store: CounterStore,
  ip: string,
  now: Date,
  limits: MarvinLimits,
  opts: { chargeSpend: boolean },
): Promise<LimitDecision> {
  const minute = now.toISOString().slice(0, 16);
  const day = now.toISOString().slice(0, 10);
  const base = ipBucket(ip);

  const perMinute = await store.incr(`${base}:m:${minute}`, 1, 120);
  if (perMinute > limits.ipPerMinute) return { ok: false, reason: 'ip' };

  const perDay = await store.incr(`${base}:d:${day}`, 1, 172_800);
  if (perDay > limits.ipPerDay) return { ok: false, reason: 'ip' };

  if (!opts.chargeSpend) return { ok: true };

  const reqKey = `marvin:global:req:${day}`;
  const requests = await store.incr(reqKey, 1, 172_800);
  if (requests > limits.dailyRequests) {
    await rollback(store, reqKey, 1);
    return { ok: false, reason: 'daily' };
  }

  const centsKey = `marvin:global:cents:${day}`;
  const cents = await store.incr(centsKey, limits.reserveCents, 172_800);
  if (cents > limits.dailySpendCents) {
    await rollback(store, centsKey, limits.reserveCents);
    await rollback(store, reqKey, 1);
    return { ok: false, reason: 'spend' };
  }

  return { ok: true };
}

/** Picks the store for this process and applies the limit. Store errors propagate. */
export async function limitMarvin(
  ip: string,
  now: Date,
  opts: { chargeSpend: boolean },
  env: EnvLike = process.env,
): Promise<LimitDecision> {
  const mode = marvinGuardMode(env);
  if (mode === 'closed') return { ok: false, reason: 'unavailable' };
  const limits = resolveMarvinLimits(env);
  const creds = redisConfig(env);
  const store = mode === 'redis' && creds ? upstashCounterStore(creds) : memoryCounterStore;
  return enforceMarvinLimits(store, ip, now, limits, opts);
}
