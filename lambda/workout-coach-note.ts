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
  'Lead with the most motivating fact: a new best, a milestone, a streak, or a strong week. If something is left to do this week, end with a nudge toward it.',
  'Use only the facts in the JSON you are given. Write numbers as digits; every number must appear in the facts, though a decimal may be rounded to a whole number. Never guilt or scold; an off week is a fresh start.',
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
 * rows the HTML draws as bars. Those add a dozen numbers the note has no need
 * for, and every number here is one the check below lets through.
 */
export const coachFacts = (h: Highlights): string =>
  JSON.stringify({ ...h, targets: h.targets && { ...h.targets, rows: undefined } });

/**
 * Cleans the model's reply, or rejects it (null). Rejected when it is empty,
 * over length, or mentions a number the facts do not contain — the one mistake
 * that would make an encouraging note actively misleading.
 */
export function acceptCoachNote(reply: string, facts: string): string | null {
  const note = reply
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!note || note.length > MAX_NOTE_CHARS) return null;

  // A fact's digits, plus each decimal rounded to whole, as the block below the
  // note shows them ("up 3 kg" for 3.1).
  const known = new Set<string>();
  for (const n of facts.match(/\d+(?:\.\d+)?/g) ?? []) {
    known.add(n);
    known.add(String(Math.round(Number(n))));
  }
  if (numbersIn(note).some((n) => !known.has(n))) return null;

  return note;
}

/** The slice of the Bedrock client this module uses, so tests can stand in for it. */
export interface CoachClient {
  messages: {
    create(
      params: {
        model: string;
        max_tokens: number;
        system: string;
        messages: { role: 'user'; content: string }[];
      },
      options?: { timeout?: number; maxRetries?: number },
    ): Promise<{ content: { type: string; text?: string }[] }>;
  };
}

/** The AI opener, or null when it could not be had; never throws. */
export async function writeCoachNote(
  client: CoachClient,
  modelId: string,
  h: Highlights,
): Promise<string | null> {
  const facts = coachFacts(h);
  try {
    const response = await client.messages.create(
      {
        model: modelId,
        max_tokens: MAX_NOTE_TOKENS,
        system: COACH_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: `Facts:\n${facts}` }],
      },
      { timeout: TIMEOUT_MS, maxRetries: 1 },
    );
    const reply = response.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
    const note = acceptCoachNote(reply, facts);
    if (!note) console.warn('Coach note rejected; using the fallback opener', { reply });
    return note;
  } catch (err) {
    console.warn('Coach note unavailable; using the fallback opener', err);
    return null;
  }
}
