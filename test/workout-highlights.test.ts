import {
  computeHighlights,
  fallbackOpener,
  highlightLines,
  highlightSubject,
  type Highlights,
} from '../lambda/workout-highlights';
import { summarize, toKg, type WorkoutSet } from '../lambda/workout-schema';
import type { MuscleGroup } from '../lambda/workout-muscles';
import type { ReportTargets } from '../lambda/workout-target-report';

/** Wednesday; its ISO week starts Monday 2026-12-07. */
const AS_OF = new Date('2026-12-09T12:00:00Z');

const lift = (date: string, exercise: string, muscle: MuscleGroup, weight: number, reps: number, sets = 3): WorkoutSet[] =>
  Array.from({ length: sets }, (_, i) => ({
    date,
    exercise,
    setNo: i + 1,
    weight,
    weightKg: toKg(weight),
    reps,
    volume: weight * reps,
    volumeKg: toKg(weight * reps),
    muscle,
    notes: '',
  }));

/** Two sessions a week (Mon, Thu) for twelve weeks before the import week. */
function history(): WorkoutSet[] {
  const out: WorkoutSet[] = [];
  const day = new Date('2026-09-14T00:00:00Z');
  while (day.toISOString().slice(0, 10) < '2026-12-07') {
    for (const offset of [0, 3]) {
      const d = new Date(day);
      d.setUTCDate(d.getUTCDate() + offset);
      const date = d.toISOString().slice(0, 10);
      out.push(...lift(date, 'Bench Press', 'Chest', 200, 5), ...lift(date, 'Squat', 'Quads', 250, 5));
    }
    day.setUTCDate(day.getUTCDate() + 7);
  }
  return out;
}

const TARGETS: ReportTargets = {
  targets: [
    { muscles: ['Chest'], sets: { min: 8, max: 10 }, bonusWeekSets: null },
    { muscles: ['Quads'], sets: { min: 6, max: 9 }, bonusWeekSets: null },
  ],
  sessionsPerWeek: 2,
  menu: {
    rotation: ['upper', 'lower'],
    bonusSessions: [],
    sessions: [
      { id: 'upper', name: 'Upper', notes: '', exercises: [slot('Chest')] },
      { id: 'lower', name: 'Lower', notes: '', exercises: [slot('Quads')] },
    ],
  },
};

function slot(muscle: MuscleGroup) {
  return { order: 1, options: ['x'], muscle, sets: { min: 3, max: 3 }, reps: { min: 5, max: 8 }, rpe: null, notes: '' };
}

function highlightsFor(sets: WorkoutSet[], newDays: string[], opts: { firstImport?: boolean; targets?: ReportTargets | null; today?: string } = {}) {
  return computeHighlights({
    summaries: summarize(sets),
    sets,
    newDays,
    firstImport: opts.firstImport ?? false,
    targets: opts.targets === undefined ? TARGETS : opts.targets,
    asOf: AS_OF,
    today: opts.today ?? '2026-12-09',
  });
}

describe('computeHighlights', () => {
  it('celebrates a best set on a newly imported day, measured against every earlier day', () => {
    const sets = [...history(), ...lift('2026-12-07', 'Bench Press', 'Chest', 220, 5), ...lift('2026-12-07', 'Squat', 'Quads', 250, 5)];
    const h = highlightsFor(sets, ['2026-12-07']);

    expect(h.newSessions).toBe(1);
    expect(h.newBests).toHaveLength(1);
    expect(h.newBests[0].exercise).toBe('Bench Press');
    // 220 × (1 + 5/30) vs 200 × (1 + 5/30), in kg.
    expect(h.newBests[0].gainKg).toBeCloseTo(toKg(20 * (1 + 5 / 30)), 1);
  });

  it('calls nothing a best on a first import, where every day is new', () => {
    const sets = [...history(), ...lift('2026-12-07', 'Bench Press', 'Chest', 220, 5)];
    const days = [...new Set(sets.map((s) => s.date))];
    const h = highlightsFor(sets, days, { firstImport: true });
    expect(h.newBests).toEqual([]);
    expect(h.newSessions).toBeNull();
    expect(h.milestone).toBeNull();
  });

  it('does not call a first-ever attempt at a lift a best', () => {
    const sets = [...history(), ...lift('2026-12-07', 'Deadlift', 'Hamstrings', 300, 5)];
    expect(highlightsFor(sets, ['2026-12-07']).newBests).toEqual([]);
  });

  it('knows whether this week has secured the streak or still needs a session', () => {
    const secured = highlightsFor([...history(), ...lift('2026-12-07', 'Squat', 'Quads', 250, 5)], ['2026-12-07']);
    expect(secured.streak).toEqual({ weeks: 13, state: 'secured' });

    const atStake = highlightsFor(history(), []);
    expect(atStake.streak).toEqual({ weeks: 12, state: 'at_stake' });
  });

  it('compares the last seven days with an average week, counting empty weeks as zero', () => {
    // 2026-12-03 (Thu) is in the window; the twelve weeks before carry 23 sessions of 6 sets.
    const h = highlightsFor(history(), []);
    expect(h.thisWeek).toEqual({ sessions: 1, sets: 6, usualSessions: 1.9, usualSets: 12 });
  });

  it('names what is left to hit each target and the session that closes the gap', () => {
    // Last 7 days: 2026-12-03 only, 3 chest + 3 quad sets.
    const h = highlightsFor(history(), []);
    expect(h.targets).toEqual({
      toGo: [
        { name: 'Chest', sets: 5 },
        { name: 'Quads', sets: 3 },
      ],
      met: 0,
      total: 2,
      rows: [
        { name: 'Chest', sets: 3, min: 8, max: 10 },
        { name: 'Quads', sets: 3, min: 6, max: 9 },
      ],
    });
    expect(h.nextSession).toEqual({ name: 'Upper', focus: ['Chest'], rest: false });
  });

  it('does not send you to an upper day straight after one (the Upper B bug)', () => {
    // Everything is behind, and Upper trains more distinct muscles than Lower,
    // so a volume-only ranking picks Upper again. Chest and Lats were trained
    // today and need two days; Quads were last trained six days ago.
    const plan: ReportTargets = {
      ...TARGETS,
      targets: [
        { muscles: ['Chest'], sets: { min: 14, max: 16 }, bonusWeekSets: null },
        { muscles: ['Lats'], sets: { min: 10, max: 16 }, bonusWeekSets: null },
        { muscles: ['Quads'], sets: { min: 10, max: 16 }, bonusWeekSets: null },
      ],
      menu: {
        rotation: ['upper', 'lower'],
        bonusSessions: [],
        sessions: [
          { id: 'upper', name: 'Upper', notes: '', exercises: [slot('Chest'), slot('Lats')] },
          { id: 'lower', name: 'Lower', notes: '', exercises: [slot('Quads')] },
        ],
      },
    };
    const sets = [
      ...history(),
      ...lift('2026-12-09', 'Bench Press', 'Chest', 200, 5),
      ...lift('2026-12-09', 'Lat Pulldown', 'Lats', 150, 10),
    ];
    expect(highlightsFor(sets, ['2026-12-09'], { targets: plan }).nextSession).toEqual({
      name: 'Lower',
      focus: ['Quads'],
      rest: false,
    });
  });

  it('suggests rest when every session would land on muscles still recovering', () => {
    const sets = [
      ...history(),
      ...lift('2026-12-09', 'Bench Press', 'Chest', 200, 5),
      ...lift('2026-12-09', 'Squat', 'Quads', 250, 5),
    ];
    const next = highlightsFor(sets, ['2026-12-09']).nextSession;
    expect(next?.rest).toBe(true);
    expect(next?.focus).toEqual([]);
  });

  it('judges recovery from the owner\'s local day, not the UTC one', () => {
    // Chest on the 8th, quads on the 9th. Only "today" differs between the two
    // calls: on the 8th chest was trained today (and the 9th has not happened),
    // so Lower; on the 10th chest has had its two days and quads have not.
    const sets = [
      ...history(),
      ...lift('2026-12-08', 'Bench Press', 'Chest', 200, 5),
      ...lift('2026-12-09', 'Squat', 'Quads', 250, 5),
    ];
    const days = ['2026-12-08', '2026-12-09'];
    expect(highlightsFor(sets, days, { today: '2026-12-08' }).nextSession?.name).toBe('Lower');
    expect(highlightsFor(sets, days, { today: '2026-12-10' }).nextSession?.name).toBe('Upper');
  });

  it('suggests no session when every target is met', () => {
    const big = [
      ...history(),
      ...lift('2026-12-07', 'Bench Press', 'Chest', 200, 5, 6),
      ...lift('2026-12-07', 'Squat', 'Quads', 250, 5, 4),
    ];
    const h = highlightsFor(big, ['2026-12-07']);
    expect(h.targets?.toGo).toEqual([]);
    expect(h.nextSession).toBeNull();
  });

  it('calls out a round number of workout days crossed by this import', () => {
    // History has 24 workout days; two more would not cross 50, so pad to 49.
    const sets = [...history()];
    for (let i = 0; i < 25; i += 1) sets.push(...lift(`2025-01-${String(i + 1).padStart(2, '0')}`, 'Squat', 'Quads', 100, 5, 1));
    sets.push(...lift('2026-12-07', 'Squat', 'Quads', 250, 5));
    expect(highlightsFor(sets, ['2026-12-07']).milestone).toBe(50);
  });
});

const BASE: Highlights = {
  newSessions: 2,
  newBests: [],
  milestone: null,
  streak: { weeks: 9, state: 'at_stake' },
  thisWeek: { sessions: 3, sets: 54, usualSessions: 2.8, usualSets: 49 },
  targets: { toGo: [{ name: 'Chest', sets: 2 }], met: 4, total: 5, rows: [] },
  nextSession: { name: 'Upper A', focus: ['Chest'], rest: false },
};

describe('highlight text', () => {
  it('turns a rest suggestion into a rest line that still names the fallback session', () => {
    const lines = highlightLines({ ...BASE, nextSession: { name: 'Lower A', focus: [], rest: true } });
    expect(lines).toContain('😴 Rest day next — everything is still recovering. Training anyway? Lower A.');
  });

  it('leads with the streak, the week, what is left and the next session', () => {
    expect(highlightLines(BASE)).toEqual([
      '🔥 Streak: 9 weeks in a row — one session by Sunday makes it 10.',
      '📈 Last 7 days: 3 sessions, 54 sets — above your usual week',
      '   (usual week: 2.8 sessions, 49 sets)',
      '🎯 4 of 5 weekly targets hit. To go: Chest 2 sets',
      '➡️ Next session: Upper A (Chest)',
    ]);
  });

  it('puts a new best first, in kilograms with the export\'s pounds beside', () => {
    const h = { ...BASE, newBests: [{ exercise: 'Bench Press', e1rmKg: 102.4, e1rm: 225.8, gainKg: 3.1 }] };
    expect(highlightLines(h).slice(0, 2)).toEqual([
      '🏆 New best',
      '   Bench Press: est. 1RM 102 kg (226 lb) — up 3 kg',
    ]);
    expect(highlightSubject(h)).toBe('Workout import · 🏆 New best on Bench Press · 🔥 9-week streak · 🎯 2 sets to go');
    expect(fallbackOpener(h)).toContain('Bench Press');
  });

  it('frames a lapsed streak and a finished week as wins, not shortfalls', () => {
    const h: Highlights = {
      ...BASE,
      streak: { weeks: 0, state: 'lapsed' },
      targets: { toGo: [], met: 5, total: 5, rows: [] },
      nextSession: null,
    };
    const lines = highlightLines(h);
    expect(lines).toContain('🔥 Streak: one session this week starts a new one.');
    expect(lines).toContain('🎯 All 5 weekly targets hit. Great week.');
    expect(highlightSubject(h)).toBe('Workout import · +2 sessions · 🎯 All targets hit');
  });

  it('keeps the subject minimal when there is nothing to report', () => {
    const h: Highlights = { ...BASE, newSessions: 0, streak: { weeks: 1, state: 'secured' }, targets: null, thisWeek: null, nextSession: null };
    expect(highlightSubject(h)).toBe('Workout import');
    expect(fallbackOpener(h)).toBe('Your log is up to date. Here is where you stand.');
  });
});
