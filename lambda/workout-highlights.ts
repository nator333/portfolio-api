import type { MuscleGroup } from './workout-muscles';
import { windowBounds, type VolumeStatus } from './muscle-volume-status';
import {
  DEFAULT_RECOVERY,
  recommendTraining,
  recoveryDaysFor,
  type TrainingDay,
} from './training-recommendation';
import {
  estimate1rm,
  isoWeek,
  SOURCE_WEIGHT_UNIT,
  toKg,
  type WorkoutSet,
  type WorkoutSummaries,
} from './workout-schema';
import { lastSevenDays, rowName, targetRows, type ReportTargets } from './workout-target-report';

/**
 * The top of the import email: what went well and what to do next.
 *
 * The rest of the report is a ledger — every figure, in the same order each
 * time — which is the right reference and the wrong opening. This module picks
 * the few things worth celebrating or acting on (a new best, the streak, this
 * week against an ordinary week, what is left to hit the weekly targets, the
 * session that closes the gap) and phrases them to be read on a phone.
 *
 * Everything here is derived from data the report already has, and kept free
 * of AWS SDK imports so it can be tested directly.
 */

/** Days averaged over for "your usual week" — twelve weeks, as the details use. */
const BASELINE_DAYS = 12 * 7;
/** New bests shown; more than this reads as a list, not a highlight. */
const MAX_BESTS = 3;
/** Every this-many workout days is called out as a milestone. */
const MILESTONE_EVERY = 50;

export interface NewBest {
  readonly exercise: string;
  readonly e1rmKg: number;
  /** The same estimate in the export's unit (pounds). */
  readonly e1rm: number;
  /** Rise over the best from before this import, in kilograms. */
  readonly gainKg: number;
}

/**
 * Where the weekly streak stands relative to the current ISO week:
 * `secured` — this week already has a session; `at_stake` — last week did and
 * this week still needs one; `lapsed` — the streak has already ended.
 */
export type StreakState = 'secured' | 'at_stake' | 'lapsed';

export interface Highlights {
  /** Workout days this import added; null on a first import, where all of them are new. */
  readonly newSessions: number | null;
  readonly newBests: readonly NewBest[];
  /** A round number of workout days crossed by this import; null when none was. */
  readonly milestone: number | null;
  readonly streak: { readonly weeks: number; readonly state: StreakState };
  /** The trailing seven days against the twelve weeks before them; null with no history. */
  readonly thisWeek: {
    readonly sessions: number;
    readonly sets: number;
    readonly usualSessions: number;
    readonly usualSets: number;
  } | null;
  /** Null when the plan publishes no targets. */
  readonly targets: {
    /** Targets still short of the bottom of their range, with what would close each. */
    readonly toGo: readonly { readonly name: string; readonly sets: number }[];
    readonly met: number;
    readonly total: number;
    /** Every target this week, in plan order — what the HTML email draws as progress bars. */
    readonly rows: readonly TargetProgress[];
  } | null;
  /** The plan session that trains the most of what is behind; null when nothing is. */
  readonly nextSession: {
    readonly name: string;
    /** What it trains that is both behind and recovered; may be empty. */
    readonly focus: readonly string[];
    /**
     * Every session would land mostly on muscles still recovering: rest first.
     * `name` is then the least-bad session, for training anyway.
     */
    readonly rest: boolean;
  } | null;
}

export interface TargetProgress {
  readonly name: string;
  /** Sets counted toward the target in the last seven days (combined, for a shared target). */
  readonly sets: number;
  readonly min: number;
  readonly max: number;
}

export interface HighlightInput {
  readonly summaries: WorkoutSummaries;
  readonly sets: readonly WorkoutSet[];
  readonly newDays: readonly string[];
  /** True when there was no earlier import to compare against. */
  readonly firstImport: boolean;
  readonly targets: ReportTargets | null;
  readonly asOf: Date;
  /**
   * The owner's local date, YYYY-MM-DD: what "today" means for recovery and the
   * streak. An import late in the evening is still that evening's day, not
   * tomorrow's in UTC — the same "today" the training-recommendation tool uses.
   */
  readonly today: string;
}

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (date: string, n: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoDate(d);
};
const round1 = (n: number): number => Math.round(n * 10) / 10;

export function computeHighlights(input: HighlightInput): Highlights {
  const { summaries, firstImport, newDays, asOf, today } = input;
  const { meta } = summaries;

  const priorDays = meta.workoutDays - newDays.length;
  const milestoneReached = Math.floor(meta.workoutDays / MILESTONE_EVERY) * MILESTONE_EVERY;
  const milestone =
    !firstImport && milestoneReached > 0 && priorDays < milestoneReached ? milestoneReached : null;

  return {
    newSessions: firstImport ? null : newDays.length,
    newBests: firstImport ? [] : newBests(input),
    milestone,
    streak: streak(summaries, today),
    thisWeek: thisWeek(summaries, asOf),
    ...targetHighlights(input),
  };
}

/**
 * Lifts whose best estimated 1RM was set on a day this import added, against
 * the best from every earlier day. A lift with no earlier estimate is skipped:
 * a first attempt is a baseline, not a record.
 */
function newBests({ summaries, sets, newDays }: HighlightInput): NewBest[] {
  const fresh = new Set(newDays);
  const earlierBest = new Map<string, number>();
  for (const s of sets) {
    if (fresh.has(s.date)) continue;
    const e1rm = estimate1rm(s.weight, s.reps);
    if (e1rm > (earlierBest.get(s.exercise) ?? 0)) earlierBest.set(s.exercise, e1rm);
  }

  return summaries.exercises
    .filter((e) => e.bestE1rm > 0 && fresh.has(e.bestE1rmDate))
    .flatMap((e) => {
      const before = earlierBest.get(e.sk) ?? 0;
      if (before <= 0 || e.bestE1rm <= before) return [];
      return [{ best: e, before }];
    })
    // Relative gain, so a 2 kg rise on a curl is not buried under 5 kg on a squat.
    .sort((a, b) => b.best.bestE1rm / b.before - a.best.bestE1rm / a.before)
    .slice(0, MAX_BESTS)
    .map(({ best, before }) => ({
      exercise: best.sk,
      e1rmKg: best.bestE1rmKg,
      e1rm: best.bestE1rm,
      gainKg: toKg(best.bestE1rm - before),
    }));
}

function streak(summaries: WorkoutSummaries, today: string): Highlights['streak'] {
  const weeks = summaries.meta.frequency.currentStreakWeeks;
  const lastWeek = isoWeek(summaries.meta.lastDate);
  const state: StreakState =
    lastWeek === isoWeek(today)
      ? 'secured'
      : lastWeek === isoWeek(addDays(today, -7))
        ? 'at_stake'
        : 'lapsed';
  return { weeks, state };
}

/**
 * The trailing seven days (the same window the target verdicts use) against an
 * average week over the twelve before it. Calendar weeks with no training count
 * as zero, so "usual" means usual, not "usual when I went".
 */
function thisWeek(summaries: WorkoutSummaries, asOf: Date): Highlights['thisWeek'] {
  const { from, to } = windowBounds(asOf, 7);
  const baselineFrom = addDays(from, -BASELINE_DAYS);
  let sessions = 0;
  let sets = 0;
  let baselineSessions = 0;
  let baselineSets = 0;
  for (const d of summaries.days) {
    if (d.sk >= from && d.sk <= to) {
      sessions += 1;
      sets += d.sets;
    } else if (d.sk >= baselineFrom && d.sk < from) {
      baselineSessions += 1;
      baselineSets += d.sets;
    }
  }
  if (baselineSessions === 0) return null;
  const weeks = BASELINE_DAYS / 7;
  return {
    sessions,
    sets,
    usualSessions: round1(baselineSessions / weeks),
    usualSets: Math.round(baselineSets / weeks),
  };
}

function targetHighlights(input: HighlightInput): Pick<Highlights, 'targets' | 'nextSession'> {
  const { summaries, targets, asOf } = input;
  if (!targets) return { targets: null, nextSession: null };

  const days = summaries.days.map((d) => ({ date: d.sk, muscles: d.muscles }));
  const { week } = lastSevenDays(targets, days, asOf);
  const rows = targetRows(week.muscles);
  const toGo = rows
    .filter((r) => r.countedSets < r.target.min)
    .map((r) => ({ name: rowName(r), sets: Math.ceil(r.target.min - r.countedSets) }))
    .sort((a, b) => b.sets - a.sets);

  const nextSession = targets.menu && toGo.length ? pickNextSession(input, targets.menu, week.muscles) : null;

  return {
    targets: {
      toGo,
      met: rows.length - toGo.length,
      total: rows.length,
      rows: rows.map((r) => ({ name: rowName(r), sets: r.countedSets, min: r.target.min, max: r.target.max })),
    },
    nextSession,
  };
}

/**
 * The session to run next, ranked the way the training-recommendation tool's
 * `recoveryAware` answer ranks it — the same function, so the email and the
 * tool cannot disagree.
 *
 * Ranking on volume alone picked Upper B straight after an upper day: every
 * muscle was behind, and an upper session simply trains more distinct muscles
 * than a lower one. Recovery is what makes "next" mean next. Readiness (sleep,
 * HRV) is deliberately left out: it decides how hard, not which session, and
 * this Lambda has no access to it.
 */
function pickNextSession(
  { summaries, sets, today }: HighlightInput,
  menu: NonNullable<ReportTargets['menu']>,
  volume: readonly { muscle: MuscleGroup; status: VolumeStatus }[],
): Highlights['nextSession'] {
  // Exercise names let the ranking tell which session each day ran, so the
  // plan's rotation decides between sessions recovery leaves open.
  const exercisesOn = new Map<string, Set<string>>();
  for (const set of sets) {
    if (!exercisesOn.has(set.date)) exercisesOn.set(set.date, new Set());
    exercisesOn.get(set.date)!.add(set.exercise);
  }
  const trainingDays: TrainingDay[] = summaries.days.map((d) => ({
    date: d.sk,
    muscles: Object.keys(d.muscles).filter((m) => (d.muscles[m as MuscleGroup] ?? 0) > 0),
    exercises: [...(exercisesOn.get(d.sk) ?? [])],
  }));
  const { recoveryAware } = recommendTraining({
    readiness: { status: 'unavailable', date: null, verdict: null, reasons: [] },
    volume,
    rotation: menu.rotation,
    bonusSessions: menu.bonusSessions,
    sessions: menu.sessions,
    today,
    trainingDays,
  });
  const best = recoveryAware.session;
  if (!best) return null;

  const recovered = (muscle: MuscleGroup): boolean => {
    const days = best.recovery.daysSinceByMuscle[muscle];
    return days === null || days === undefined || days >= recoveryDaysFor(muscle, DEFAULT_RECOVERY);
  };
  return {
    name: best.name,
    focus: best.behind.filter((b) => recovered(b.muscle)).map((b) => b.muscle),
    rest: recoveryAware.restSuggested,
  };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const kg = (n: number): string => `${Math.round(n)} kg`;
const gain = (n: number): string => `${n >= 1 ? Math.round(n) : n.toFixed(1)} kg`;

/**
 * One encouraging sentence written without a model — the opener whenever the
 * AI note is unavailable, and the shape that note is asked to improve on.
 */
export function fallbackOpener(h: Highlights): string {
  if (h.newBests.length) {
    const [top] = h.newBests;
    return `New best on ${top.exercise} — that's what all those sets were for.`;
  }
  if (h.milestone) return `Workout number ${h.milestone} is in the books. Keep stacking them.`;
  if (h.newSessions === null) return 'Your full history is in. Here is where you stand.';
  if (h.newSessions > 0) {
    return `${plural(h.newSessions, 'more session')} logged — nice work.`;
  }
  return 'Your log is up to date. Here is where you stand.';
}

/** The streak as one sentence, shared by the text and HTML emails. */
export function streakMessage({ weeks, state }: Highlights['streak']): string {
  if (state === 'lapsed') return 'one session this week starts a new one.';
  if (state === 'secured') return `${plural(weeks, 'week')} in a row — this week is already in the bag.`;
  return `${plural(weeks, 'week')} in a row — one session by Sunday makes it ${weeks + 1}.`;
}

/** The highlight block, one short paragraph per item worth saying. */
export function highlightLines(h: Highlights): string[] {
  const lines: string[] = [];

  if (h.newBests.length) {
    lines.push(`🏆 New best${h.newBests.length === 1 ? '' : 's'}`);
    for (const b of h.newBests) {
      lines.push(
        `   ${b.exercise}: est. 1RM ${kg(b.e1rmKg)} (${Math.round(b.e1rm)} ${SOURCE_WEIGHT_UNIT}) — up ${gain(b.gainKg)}`,
      );
    }
  }

  if (h.milestone) lines.push(`🎉 Milestone: workout #${h.milestone} logged.`);

  lines.push(`🔥 Streak: ${streakMessage(h.streak)}`);

  if (h.thisWeek) {
    const w = h.thisWeek;
    const ahead = w.sets > w.usualSets ? ' — above your usual week' : '';
    lines.push(
      `📈 Last 7 days: ${plural(w.sessions, 'session')}, ${plural(w.sets, 'set')}${ahead}`,
      `   (usual week: ${w.usualSessions} sessions, ${w.usualSets} sets)`,
    );
  }

  if (h.targets) {
    if (h.targets.toGo.length === 0) {
      lines.push(`🎯 All ${h.targets.total} weekly targets hit. Great week.`);
    } else {
      const left = h.targets.toGo.map((t) => `${t.name} ${plural(t.sets, 'set')}`).join(', ');
      lines.push(
        `🎯 ${h.targets.met} of ${h.targets.total} weekly targets hit. To go: ${left}`,
      );
    }
  }

  if (h.nextSession) lines.push(nextSessionLine(h.nextSession));

  return lines;
}

/** The next step as one line, shared by the text and HTML emails. */
export function nextSessionLine(next: NonNullable<Highlights['nextSession']>): string {
  if (next.rest) {
    return `😴 Rest day next — everything is still recovering. Training anyway? ${next.name}.`;
  }
  const focus = next.focus.length ? ` (${next.focus.join(', ')})` : '';
  return `➡️ Next session: ${next.name}${focus}`;
}

/** The subject: the single best thing first, then the streak, then what is left. */
export function highlightSubject(h: Highlights): string {
  const parts: string[] = [];
  if (h.newBests.length) parts.push(`🏆 New best on ${h.newBests[0].exercise}`);
  else if (h.milestone) parts.push(`🎉 Workout #${h.milestone}`);
  else if (h.newSessions) parts.push(`+${plural(h.newSessions, 'session')}`);

  if (h.streak.state !== 'lapsed' && h.streak.weeks >= 2) parts.push(`🔥 ${h.streak.weeks}-week streak`);

  if (h.targets) {
    const left = h.targets.toGo.reduce((n, t) => n + t.sets, 0);
    parts.push(left ? `🎯 ${plural(left, 'set')} to go` : '🎯 All targets hit');
  }

  return ['Workout import', ...parts].join(' · ');
}
