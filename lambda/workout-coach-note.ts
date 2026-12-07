import type { Highlights } from './workout-highlights';

/**
 * The AI-written opening line of the import email.
 *
 * The highlight block underneath is built by code, so it is always there and
 * always right; this is one or two sentences on top, in a coach's voice, that
 * read differently each time. It is strictly optional: any failure, timeout, or
 * reply that does not pass `acceptCoachNote` falls back to the code-written
 * opener, and the email goes out either way.
 *
 * The model sees only the highlights, never the raw log, and the reply is
 * checked number by number against them, so the note cannot report a best or a
 * streak that did not happen.
 */

/** A sentence or two; a longer reply is the model ignoring the brief. */
const MAX_NOTE_CHARS = 280;
const MAX_NOTE_TOKENS = 150;
/** Long enough for a cold start, short enough not to hold up the email. */
const TIMEOUT_MS = 15_000;

export const COACH_SYSTEM_PROMPT = [
  'You write the first line of an email a lifter gets each time they upload their workout log.',
  'Write one or two short sentences (under 40 words) in a warm, direct coaching voice, addressed to the reader as "you".',
  'Lead with the most motivating fact: a new best, a milestone, a streak, or a strong week. If something is left to do this week, end with a nudge toward the next session; do not add up everything that is left, which reads as a mountain rather than a step.',
  'Use only the facts in the JSON you are given. Write numbers as digits; every number must appear in the facts, though a decimal may be rounded to a whole number. Do not do arithmetic: the "derived" object already holds the sums and differences you may want. Never guilt or scold; an off week is a fresh start.',
  'No greeting, no sign-off, no emoji, no markdown, no quotation marks. Reply with the sentences only.',
].join(' ');

/**
 * Spelled-out numbers the check also catches. "one" is left out: it is far
 * more often a pronoun ("a strong one") than a count.
 */
const NUMBER_WORDS = [
  'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
  'eighteen', 'nineteen', 'twenty',
];

/** Every number in a text, digits and spelled-out words alike, as digit strings. */
function numbersIn(text: string): string[] {
  const digits = text.match(/\d+(?:\.\d+)?/g) ?? [];
  const words = (text.toLowerCase().match(/[a-z]+/g) ?? [])
    .map((w) => NUMBER_WORDS.indexOf(w))
    .filter((i) => i !== -1)
    .map((i) => String(i + 2));
  return [...digits, ...words];
}

/**
 * The facts the model may draw on, as JSON: the highlights, less the per-target
 * rows the HTML draws as bars (a dozen numbers the note has no need for, each
 * one the check below would let through), plus `derived`.
 *
 * `derived` holds the arithmetic a coach reaches for: the streak after one
 * more week, how far this week is from a usual one. Without it the model works
 * these out itself — "one more session makes it 22 weeks" — and the check,
 * finding 22 nowhere in the facts, throws an accurate note away.
 */
export function coachFacts(h: Highlights): string {
  const derived = {
    streakWeeksAfterThisWeek: h.streak.state === 'lapsed' ? 1 : h.streak.state === 'at_stake' ? h.streak.weeks + 1 : h.streak.weeks,
    targetsBehind: h.targets?.toGo.length ?? 0,
    setsVsUsualWeek: h.thisWeek ? h.thisWeek.sets - h.thisWeek.usualSets : undefined,
  };
  return JSON.stringify({ ...h, targets: h.targets && { ...h.targets, rows: undefined }, derived });
}

/** Every number in the note that the facts do not hold, as written in the note. */
export function unknownNumbers(note: string, facts: string): string[] {
  // A fact's digits, plus each decimal rounded to whole, as the block below the
  // note shows them ("up 3 kg" for 3.1). Signs are dropped on both sides: a
  // derived "-5" is written "5 sets short".
  const known = new Set<string>();
  for (const n of facts.match(/\d+(?:\.\d+)?/g) ?? []) {
    known.add(n);
    known.add(String(Math.round(Number(n))));
  }
  return [...new Set(numbersIn(note).filter((n) => !known.has(n)))];
}

const tidy = (reply: string): string =>
  reply
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Cleans the model's reply, or rejects it (null). Rejected when it is empty,
 * over length, or mentions a number the facts do not contain — the one mistake
 * that would make an encouraging note actively misleading.
 */
export function acceptCoachNote(reply: string, facts: string): string | null {
  return judge(reply, facts).note;
}

/** The verdict on one reply, with what to tell the model if it is rejected. */
function judge(reply: string, facts: string): { note: string | null; problem?: string } {
  const note = tidy(reply);
  if (!note) return { note: null, problem: 'The reply was empty.' };
  if (note.length > MAX_NOTE_CHARS) {
    return { note: null, problem: `The reply was ${note.length} characters; keep it under ${MAX_NOTE_CHARS}.` };
  }
  const unknown = unknownNumbers(note, facts);
  if (unknown.length) {
    return {
      note: null,
      problem: `These numbers are not in the facts: ${unknown.join(', ')}. Use only numbers that appear in the facts, or none.`,
    };
  }
  return { note };
}

/** The slice of the Bedrock client this module uses, so tests can stand in for it. */
export interface CoachClient {
  messages: {
    create(
      params: {
        model: string;
        max_tokens: number;
        system: string;
        messages: { role: 'user' | 'assistant'; content: string }[];
      },
      options?: { timeout?: number; maxRetries?: number },
    ): Promise<{ content: { type: string; text?: string }[] }>;
  };
}

/** Attempts at a note that passes the check: the first, and one rewrite told what was wrong. */
const MAX_ATTEMPTS = 2;

/**
 * The AI opener, or null when it could not be had; never throws.
 *
 * A rejected reply gets one rewrite, with the reason, before giving up: the
 * usual failure is one stray number in an otherwise good note, which the model
 * fixes readily once told which.
 */
export async function writeCoachNote(
  client: CoachClient,
  modelId: string,
  h: Highlights,
): Promise<string | null> {
  const facts = coachFacts(h);
  const messages: { role: 'user' | 'assistant'; content: string }[] = [
    { role: 'user', content: `Facts:\n${facts}` },
  ];
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const response = await client.messages.create(
        { model: modelId, max_tokens: MAX_NOTE_TOKENS, system: COACH_SYSTEM_PROMPT, messages },
        { timeout: TIMEOUT_MS, maxRetries: 1 },
      );
      const reply = response.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('');
      const { note, problem } = judge(reply, facts);
      if (note) return note;

      const last = attempt === MAX_ATTEMPTS;
      console.warn(
        last ? 'Coach note rejected; using the fallback opener' : 'Coach note rejected; asking for a rewrite',
        { attempt, reply, problem },
      );
      messages.push(
        { role: 'assistant', content: reply },
        { role: 'user', content: `${problem} Rewrite the note.` },
      );
    }
    return null;
  } catch (err) {
    console.warn('Coach note unavailable; using the fallback opener', err);
    return null;
  }
}
