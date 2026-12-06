import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_FILE_CACHE, fileResponseHeaders } from '@/lib/file-cache';
import { MARVIN_LIMITS, marvinLimitsFromEnv, trimMarvinHistory } from '@/lib/marvin-limits';
import {
  enforceMarvinLimits,
  marvinBodySchema,
  marvinGuardMode,
  redisConfig,
  resetMemoryCounters,
  resolveMarvinLimits,
  upstashCounterStore,
  type CounterStore,
} from '@/lib/marvin-guard';

function store(seed: Record<string, number> = {}): CounterStore & { values: Map<string, number> } {
  const values = new Map(Object.entries(seed));
  return {
    values,
    async incr(key, by) {
      const n = (values.get(key) ?? 0) + by;
      values.set(key, n);
      return n;
    },
    async decr(key, by) {
      values.set(key, Math.max(0, (values.get(key) ?? 0) - by));
    },
  };
}

const limits = { ...MARVIN_LIMITS };
const now = new Date('2026-12-06T20:41:00.000Z');

afterEach(() => resetMemoryCounters());

describe('public file cache headers', () => {
  it('marks id-addressed public files cacheable for a year on the CDN', () => {
    const headers = fileResponseHeaders('image/webp', false);
    expect(headers['Cache-Control']).toBe(PUBLIC_FILE_CACHE);
    expect(headers['Cache-Control']).toContain('public');
    expect(headers['Cache-Control']).toContain('s-maxage=31536000');
    expect(headers['Cache-Control']).toContain('immutable');
    expect(headers['CDN-Cache-Control']).toContain('s-maxage=31536000');
    expect(headers['Vercel-CDN-Cache-Control']).toContain('immutable');
    for (const value of Object.values(headers)) expect(value).not.toMatch(/stale-while-revalidate|no-store/i);
  });

  it('keeps private receipts out of shared caches', () => {
    const headers = fileResponseHeaders('application/pdf', true);
    expect(headers['Cache-Control']).toBe('private, no-store');
    expect(headers['CDN-Cache-Control']).toContain('no-store');
    expect(headers['Vercel-CDN-Cache-Control']).toContain('no-store');
    expect(headers['Content-Disposition']).toBe('inline');
  });
});

describe('marvin input caps', () => {
  it('rejects a transcript that is too long', () => {
    const messages = Array.from({ length: 9 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: 'hola',
    }));
    expect(marvinBodySchema.safeParse({ messages }).success).toBe(false);
  });

  it('rejects more than 4000 characters in total', () => {
    const messages = [
      { role: 'user', content: 'a'.repeat(1000) },
      { role: 'assistant', content: 'b'.repeat(1000) },
      { role: 'user', content: 'c'.repeat(1000) },
      { role: 'assistant', content: 'd'.repeat(1000) },
      { role: 'user', content: 'e' },
    ];
    expect(marvinBodySchema.safeParse({ messages }).success).toBe(false);
  });

  it('accepts a short conversation and trims the client window to match', () => {
    const long = Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `m${i}`.padEnd(800, 'x'),
    }));
    const trimmed = trimMarvinHistory(long);
    expect(trimmed.length).toBeLessThanOrEqual(MARVIN_LIMITS.maxMessages);
    expect(trimmed[0].role).toBe('user');
    expect(trimmed[trimmed.length - 1].role).toBe('user');
    expect(trimmed.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(MARVIN_LIMITS.maxTotalChars);
    expect(marvinBodySchema.safeParse({ locale: 'es', messages: trimmed }).success).toBe(true);
  });
});

describe('marvin shared limits', () => {
  it('allows a normal reply and reserves spend once', async () => {
    const s = store();
    const decision = await enforceMarvinLimits(s, '203.0.113.8', now, limits, { chargeSpend: true });
    expect(decision).toEqual({ ok: true });
    expect([...s.values.values()]).toContain(limits.reserveCents);
  });

  it('does not charge the daily budget when the model will not be called', async () => {
    const s = store();
    expect(await enforceMarvinLimits(s, '203.0.113.8', now, limits, { chargeSpend: false })).toEqual({ ok: true });
    expect([...s.values.keys()].some((k) => k.startsWith('marvin:global'))).toBe(false);
  });

  it('blocks the sixth request in the same minute', async () => {
    const s = store();
    for (let i = 0; i < limits.ipPerMinute; i++) {
      expect(await enforceMarvinLimits(s, '203.0.113.9', now, limits, { chargeSpend: false })).toEqual({ ok: true });
    }
    expect(await enforceMarvinLimits(s, '203.0.113.9', now, limits, { chargeSpend: true })).toEqual({ ok: false, reason: 'ip' });
  });

  it('rolls the global request counter back when the daily cap is passed', async () => {
    const day = '2026-12-06';
    const s = store({ [`marvin:global:req:${day}`]: limits.dailyRequests });
    const decision = await enforceMarvinLimits(s, '203.0.113.10', now, limits, { chargeSpend: true });
    expect(decision).toEqual({ ok: false, reason: 'daily' });
    expect(s.values.get(`marvin:global:req:${day}`)).toBe(limits.dailyRequests);
    expect(s.values.has(`marvin:global:cents:${day}`)).toBe(false);
  });

  it('rolls spend and the request counter back when the cent cap is passed', async () => {
    const day = '2026-12-06';
    const s = store({ [`marvin:global:cents:${day}`]: limits.dailySpendCents - 1 });
    const decision = await enforceMarvinLimits(s, '203.0.113.11', now, limits, { chargeSpend: true });
    expect(decision).toEqual({ ok: false, reason: 'spend' });
    expect(s.values.get(`marvin:global:cents:${day}`)).toBe(limits.dailySpendCents - 1);
    expect(s.values.get(`marvin:global:req:${day}`)).toBe(0);
  });

  it('fails closed on Vercel when Redis is not configured', () => {
    expect(marvinGuardMode({ VERCEL: '1' })).toBe('closed');
    expect(marvinGuardMode({})).toBe('memory');
    expect(resolveMarvinLimits({}).dailyRequests).toBeLessThanOrEqual(10);
    expect(marvinLimitsFromEnv({ MARVIN_DAILY_REQUEST_CAP: '0' }).dailyRequests).toBe(MARVIN_LIMITS.dailyRequests);
    expect(marvinLimitsFromEnv({ MARVIN_DAILY_SPEND_CENTS: '80', MARVIN_REQUEST_RESERVE_CENTS: '90' }).reserveCents).toBe(80);
  });

  it('accepts only https Upstash or KV REST credentials', () => {
    expect(redisConfig({})).toBeNull();
    expect(redisConfig({ UPSTASH_REDIS_REST_URL: 'http://example.com', UPSTASH_REDIS_REST_TOKEN: 'secret' })).toBeNull();
    expect(redisConfig({ KV_REST_API_URL: 'https://example.upstash.io/', KV_REST_API_TOKEN: 'tok' })).toEqual({
      url: 'https://example.upstash.io',
      token: 'tok',
    });
    expect(marvinGuardMode({ UPSTASH_REDIS_REST_URL: 'https://x.upstash.io', UPSTASH_REDIS_REST_TOKEN: 't', VERCEL: '1' })).toBe('redis');
  });

  it('reads the counter from an Upstash pipeline', async () => {
    const calls: { url: string; body: string; auth: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body), auth: String(new Headers(init?.headers).get('authorization')) });
      return new Response(JSON.stringify([{ result: 3 }, { result: 1 }]), { status: 200 });
    }) as typeof fetch;
    const counter = upstashCounterStore({ url: 'https://example.upstash.io', token: 'super-secret' }, fetchImpl);
    await expect(counter.incr('marvin:global:req:2026-12-06', 1, 120)).resolves.toBe(3);
    expect(calls[0].url).toBe('https://example.upstash.io/pipeline');
    expect(calls[0].auth).toBe('Bearer super-secret');
    expect(JSON.parse(calls[0].body)).toEqual([
      ['INCRBY', 'marvin:global:req:2026-12-06', '1'],
      ['EXPIRE', 'marvin:global:req:2026-12-06', '120'],
    ]);
  });

  it('fails the counter when Redis returns an error', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify([{ error: 'nope' }]), { status: 200 })) as typeof fetch;
    const counter = upstashCounterStore({ url: 'https://example.upstash.io', token: 't' }, fetchImpl);
    await expect(counter.incr('k', 1, 60)).rejects.toThrow(/redis/i);
  });
});
