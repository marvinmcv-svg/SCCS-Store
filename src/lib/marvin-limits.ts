/**
 * Caps for Marvin. The model call itself is in the route; these bounds
 * exist so one request cannot send a long transcript or a huge body.
 * This module is imported by the chat widget, so it stays free of server
 * and SDK code.
 */
export const MARVIN_LIMITS = {
  ipPerMinute: 5,
  ipPerDay: 20,
  /** Shared ceiling across every visitor, per UTC day. */
  dailyRequests: 40,
  /** Shared spend ceiling in US cents, per UTC day. */
  dailySpendCents: 200,
  /**
   * Reserved up front for one accepted reply, including up to
   * `maxToolRounds` extra model calls. Pessimistic on purpose.
   */
  reserveCents: 10,
  maxTokens: 1000,
  maxMessages: 8,
  maxMessageChars: 1000,
  maxTotalChars: 4000,
  maxBodyChars: 12_000,
  maxToolRounds: 2,
} as const;

export type MarvinLimits = {
  ipPerMinute: number;
  ipPerDay: number;
  dailyRequests: number;
  dailySpendCents: number;
  reserveCents: number;
  maxTokens: number;
  maxMessages: number;
  maxMessageChars: number;
  maxTotalChars: number;
  maxBodyChars: number;
  maxToolRounds: number;
};

function positiveInt(raw: string | undefined, fallback: number, max: number) {
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) return fallback;
  return n;
}

export type EnvLike = Record<string, string | undefined>;

/** Env overrides are optional. Invalid values keep the defaults. */
export function marvinLimitsFromEnv(env: EnvLike = process.env): MarvinLimits {
  const dailySpendCents = positiveInt(env.MARVIN_DAILY_SPEND_CENTS, MARVIN_LIMITS.dailySpendCents, 100_000);
  let reserveCents = positiveInt(env.MARVIN_REQUEST_RESERVE_CENTS, MARVIN_LIMITS.reserveCents, 10_000);
  if (reserveCents > dailySpendCents) reserveCents = dailySpendCents;
  return {
    ...MARVIN_LIMITS,
    dailyRequests: positiveInt(env.MARVIN_DAILY_REQUEST_CAP, MARVIN_LIMITS.dailyRequests, 10_000),
    dailySpendCents,
    reserveCents,
  };
}

export type MarvinTurn = { role: 'user' | 'assistant'; content: string };

/** Keep the newest turns that fit the server caps, starting and ending with the user. */
export function trimMarvinHistory<T extends MarvinTurn>(messages: T[]): T[] {
  const cleaned = messages
    .map((m) => ({ ...m, content: m.content.trim().slice(0, MARVIN_LIMITS.maxMessageChars) }))
    .filter((m) => m.content.length > 0);
  let window = cleaned.slice(-MARVIN_LIMITS.maxMessages);
  const total = () => window.reduce((n, m) => n + m.content.length, 0);
  const dropLeadingAssistant = () => {
    while (window.length && window[0].role !== 'user') window = window.slice(1);
  };
  dropLeadingAssistant();
  while (window.length > 1 && total() > MARVIN_LIMITS.maxTotalChars) {
    window = window.slice(1);
    dropLeadingAssistant();
  }
  if (window.length && window[window.length - 1].role !== 'user') window = window.slice(0, -1);
  return window;
}
