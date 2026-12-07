import { acceptCoachNote, coachFacts, unknownNumbers, writeCoachNote, type CoachClient } from '../lambda/workout-coach-note';
import type { Highlights } from '../lambda/workout-highlights';

const H: Highlights = {
  newSessions: 2,
  newBests: [{ exercise: 'Bench Press', e1rmKg: 102.4, e1rm: 225.8, gainKg: 3.1 }],
  milestone: null,
  streak: { weeks: 9, state: 'at_stake' },
  thisWeek: null,
  targets: { toGo: [{ name: 'Chest', sets: 2 }], met: 4, total: 5, rows: [{ name: 'Chest', sets: 6, min: 8, max: 10 }] },
  nextSession: null,
};
const FACTS = coachFacts(H);

describe('acceptCoachNote', () => {
  it('keeps a note whose numbers all come from the facts, tidied up', () => {
    expect(acceptCoachNote('  "A new Bench Press best and 9 straight weeks.\n2 chest sets to go."  ', FACTS)).toBe(
      'A new Bench Press best and 9 straight weeks. 2 chest sets to go.',
    );
  });

  it('rejects a note that invents a number', () => {
    expect(acceptCoachNote('Up 7 kg on bench!', FACTS)).toBeNull();
    expect(acceptCoachNote('A 12-week streak!', FACTS)).toBeNull();
    // Spelled out, the same invention.
    expect(acceptCoachNote('Twelve weeks strong!', FACTS)).toBeNull();
  });

  it('accepts a decimal fact rounded to whole, and spelled-out numbers the facts hold', () => {
    expect(acceptCoachNote('Up 3 kg on Bench Press, nine weeks running.', FACTS)).toBe(
      'Up 3 kg on Bench Press, nine weeks running.',
    );
    expect(acceptCoachNote('Nice — one more session keeps it going.', FACTS)).not.toBeNull();
  });

  it('rejects an empty or rambling reply', () => {
    expect(acceptCoachNote('   ', FACTS)).toBeNull();
    expect(acceptCoachNote('Great work. '.repeat(40), FACTS)).toBeNull();
  });
});

const client = (reply: () => Promise<string>): CoachClient & { calls: unknown[] } => {
  const calls: unknown[] = [];
  return {
    calls,
    messages: {
      create: async (params) => {
        calls.push(params);
        return { content: [{ type: 'text', text: await reply() }] };
      },
    },
  };
};

describe('writeCoachNote', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('asks the model with the highlights as facts and returns the accepted note', async () => {
    const c = client(async () => 'New Bench Press best — 9 weeks running.');
    await expect(writeCoachNote(c, 'model-x', H)).resolves.toBe('New Bench Press best — 9 weeks running.');
    expect(c.calls[0]).toMatchObject({ model: 'model-x', messages: [{ role: 'user', content: `Facts:\n${FACTS}` }] });
  });

  it('asks for one rewrite, naming the numbers, and keeps the rewrite if it passes', async () => {
    const replies = ['A 12-week streak and up 7 kg!', 'A new Bench Press best — 9 weeks running.'];
    const c = client(async () => replies.shift()!);
    await expect(writeCoachNote(c, 'm', H)).resolves.toBe('A new Bench Press best — 9 weeks running.');
    expect(c.calls).toHaveLength(2);
    const retry = (c.calls[1] as { messages: { role: string; content: string }[] }).messages;
    expect(retry[1]).toEqual({ role: 'assistant', content: 'A 12-week streak and up 7 kg!' });
    expect(retry[2].content).toContain('not in the facts: 12, 7');
  });

  it('returns null, never throws, when the call fails or the reply is rejected', async () => {
    await expect(writeCoachNote(client(async () => { throw new Error('throttled'); }), 'm', H)).resolves.toBeNull();
    const stubborn = client(async () => 'Up 50 kg!');
    await expect(writeCoachNote(stubborn, 'm', H)).resolves.toBeNull();
    // One rewrite, then the fallback: never an unbounded loop of paid calls.
    expect(stubborn.calls).toHaveLength(2);
  });
});

describe('coachFacts', () => {
  /** The highlights behind the first production rejection: a 21-week streak at stake, 10 targets behind. */
  const AT_STAKE: Highlights = {
    newSessions: 0,
    newBests: [],
    milestone: null,
    streak: { weeks: 21, state: 'at_stake' },
    thisWeek: { sessions: 1, sets: 18, usualSessions: 3.1, usualSets: 52 },
    targets: {
      toGo: Array.from({ length: 10 }, (_, i) => ({ name: `M${i}`, sets: i < 5 ? 4 : 5 })),
      met: 2,
      total: 12,
      rows: [],
    },
    nextSession: { name: 'Upper B', focus: ['Chest'], rest: false },
  };
  const facts = coachFacts(AT_STAKE);

  it('pins down why that reply was rejected: a sum the facts never held', () => {
    const reply =
      "You're 21 weeks deep on your streak and it's on the line this week. You've got 45 sets left to hit across 10 muscle groups, so get after that Upper B session and lock it in.";
    expect(unknownNumbers(reply, facts)).toEqual(['45']);
  });

  it('hands the model the arithmetic a nudge needs, so it need not invent it', () => {
    expect(JSON.parse(facts).derived).toEqual({
      streakWeeksAfterThisWeek: 22,
      targetsBehind: 10,
      setsVsUsualWeek: -34,
    });
    expect(acceptCoachNote('21 weeks strong — one session in Upper B makes it 22.', facts)).not.toBeNull();
    expect(acceptCoachNote('34 sets short of a usual week, so Upper B is a good next step.', facts)).not.toBeNull();
  });

  it('keeps the per-target bar rows out of the facts', () => {
    expect(JSON.parse(coachFacts(H)).targets.rows).toBeUndefined();
  });
});
