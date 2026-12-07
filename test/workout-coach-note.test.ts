import { acceptCoachNote, coachFacts, writeCoachNote, type CoachClient } from '../lambda/workout-coach-note';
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
    expect(acceptCoachNote('A 10-week streak!', FACTS)).toBeNull();
    // Spelled out, the same invention.
    expect(acceptCoachNote('Ten weeks strong!', FACTS)).toBeNull();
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

  it('returns null, never throws, when the call fails or the reply is rejected', async () => {
    await expect(writeCoachNote(client(async () => { throw new Error('throttled'); }), 'm', H)).resolves.toBeNull();
    await expect(writeCoachNote(client(async () => 'Up 50 kg!'), 'm', H)).resolves.toBeNull();
  });
});
