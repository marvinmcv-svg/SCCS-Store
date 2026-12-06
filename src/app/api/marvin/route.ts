import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { clientIp } from '@/lib/rate-limit';
import { getSettings } from '@/lib/settings';
import { limitMarvin, marvinBodySchema, type LimitDecision } from '@/lib/marvin-guard';
import { MARVIN_LIMITS } from '@/lib/marvin-limits';
import { MARVIN_MODEL, marvinSystemPrompt, marvinTools, runMarvinTool } from '@/lib/marvin';

export const maxDuration = 60;

const noStore = { 'Cache-Control': 'no-store' };

function hasModelKey() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

async function offline(locale: string) {
  const es = locale !== 'en';
  let whatsapp = '';
  try {
    whatsapp = (await getSettings()).store.whatsapp;
  } catch {
    whatsapp = '';
  }
  const link = whatsapp ? `https://wa.me/${whatsapp}` : '';
  const text = es
    ? `Hola, soy Marvin. En este momento no puedo responder en línea${link ? `, pero el equipo de la tienda le atiende por WhatsApp: ${link}` : ''}.`
    : `Hi, I'm Marvin. I can't answer online right now${link ? `, but the store team will help you on WhatsApp: ${link}` : ''}.`;
  return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Marvin-Mode': 'offline', ...noStore } });
}

function limited(locale: string, decision: Extract<LimitDecision, { ok: false }>) {
  const es = locale !== 'en';
  const daily = decision.reason === 'daily' || decision.reason === 'spend';
  const text = daily
    ? es
      ? 'Marvin llegó al límite del día. Escríbale a la tienda por WhatsApp.'
      : 'Marvin has reached the daily limit. Please message the store on WhatsApp.'
    : es
      ? 'Demasiados mensajes. Espere un minuto, por favor.'
      : 'Too many messages, please wait a minute.';
  return new Response(text, {
    status: 429,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Marvin-Limit': decision.reason, ...noStore },
  });
}

/**
 * POST /api/marvin — streams Marvin's reply as plain text.
 * Without an API key, or without a shared rate-limit store on Vercel,
 * it answers with a short offline message that points to WhatsApp.
 * The model is never called in those cases.
 */
export async function POST(req: Request) {
  const declared = Number(req.headers.get('content-length') || 0);
  if (declared > MARVIN_LIMITS.maxBodyChars) return new Response('Bad request', { status: 413, headers: noStore });
  const raw = await req.text();
  if (raw.length > MARVIN_LIMITS.maxBodyChars) return new Response('Bad request', { status: 413, headers: noStore });

  let json: unknown = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  const parsed = marvinBodySchema.safeParse(json);
  const locale = parsed.success ? parsed.data.locale : 'es';
  const modelOn = hasModelKey();

  let decision: LimitDecision;
  try {
    decision = await limitMarvin(await clientIp(), new Date(), { chargeSpend: parsed.success && modelOn });
  } catch {
    console.error('[marvin] rate limit store failed');
    decision = { ok: false, reason: 'unavailable' };
  }

  if (!parsed.success) {
    if (!decision.ok && decision.reason === 'ip') return limited(locale, decision);
    return new Response('Bad request', { status: 400, headers: noStore });
  }
  if (!decision.ok) {
    if (decision.reason === 'unavailable') return offline(locale);
    return limited(locale, decision);
  }
  if (!modelOn) return offline(locale);

  const { messages: history } = parsed.data;
  const es = locale !== 'en';
  const client = new Anthropic();
  const system = await marvinSystemPrompt(locale);
  const messages: Anthropic.Beta.BetaMessageParam[] = history.map((m) => ({ role: m.role, content: m.content }));
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (t: string) => controller.enqueue(encoder.encode(t));
      try {
        for (let round = 0; round <= MARVIN_LIMITS.maxToolRounds; round++) {
          const s = client.beta.messages.stream(
            {
              model: MARVIN_MODEL,
              max_tokens: MARVIN_LIMITS.maxTokens,
              output_config: { effort: 'low' },
              system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
              tools: marvinTools,
              messages,
            },
            { signal: req.signal },
          );
          s.on('text', write);
          const message = await s.finalMessage();

          if (message.stop_reason === 'refusal') {
            write(es ? 'Disculpe, no puedo ayudar con eso. ¿Puedo ayudarle con algo de la tienda?' : "Sorry, I can't help with that. Can I help with something from the store?");
            break;
          }
          const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
          if (message.stop_reason !== 'tool_use' || !toolUses.length) break;

          messages.push({ role: 'assistant', content: message.content });
          const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(
            toolUses.map(async (t) => {
              try {
                return { type: 'tool_result' as const, tool_use_id: t.id, content: await runMarvinTool(t.name, t.input, locale) };
              } catch (err) {
                return { type: 'tool_result' as const, tool_use_id: t.id, is_error: true, content: err instanceof z.ZodError ? 'Invalid input for this tool.' : 'Tool failed.' };
              }
            }),
          );
          messages.push({ role: 'user', content: results });
        }
      } catch (e) {
        if (!req.signal.aborted) {
          console.error('[marvin]', e);
          write(es ? '\n\nTuve un problema para responder. Intente de nuevo en un momento.' : '\n\nI had trouble answering. Please try again in a moment.');
        }
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Marvin-Mode': 'ai', ...noStore } });
}
