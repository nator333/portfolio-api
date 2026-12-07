import { MUSCLE_GROUPS, type MuscleGroup } from './workout-muscles';
import type { MuscleVolumeRow, VolumeStatus } from './muscle-volume-status';
import type { PlanExercise, PlanSession, Range } from './workout-plan-schema';
import type { ReadinessStatus, Verdict } from './readiness';
import type { ToolError } from './tool-error';

/**
 * "What should I train today, and how hard?" — the two halves the MCP server
 * already answers separately, joined.
 *
 * `get_muscle_volume_status` knows *what* is behind: which muscles are under
 * their weekly target. `get_readiness` knows *how hard* today can be: last
 * night's recovery. Neither alone tells a lifter what to do when chest is
 * under target but last night was four hours of sleep, and an agent asked
 * that question re-derived the join per conversation. This module is the join,
 * so there is one answer to drift from, not several.
 *
 * Two decisions, kept apart on purpose:
 *
 *   which session   answered twice, side by side: `volumeOnly` ranks the
 *                   plan's sessions by how much of what they train is
 *                   behind; `recoveryAware` by how much is behind *and*
 *                   recovered since it was last trained
 *   how hard        from readiness alone — each slot of that session adjusted
 *                   by the verdict and by its own muscle's status
 *
 * They are separate because they fail separately. Before the watch has synced,
 * the session is still knowable and useful; the intensity is not, and is
 * withheld rather than guessed — the same rule get_readiness follows.
 *
 * Readiness only ever takes volume *away* from the plan. A "push" day runs a
 * slot at the top of its prescribed range, never beyond it: the menu is
 * checked against the weekly targets when it is published (see
 * workout-plan-compliance.ts), and an adjustment that added sets on good days
 * would quietly break that guarantee.
 *
 * Recovery is why `recoveryAware` needs the log and not only the volume
 * status. The status is a rolling seven-day count, so a muscle trained
 * yesterday can still read "behind": that is what recommended Upper B on
 * 2026-10-21, the day after Upper B. A behind muscle only argues for a session
 * once it has had its minimum days off (see RecoveryConfig).
 *
 * The rotation is why `recoveryAware` also needs exercise names. The plan's
 * `rotation` is its own answer to "what next" — Upper A → Lower A → Upper B →
 * Lower B — and a score that counts behind muscles cannot stand in for it: on
 * 2026-12-07 Lower B outscored Lower A 6 to 5 only because Lower B carries a
 * lateral-raise slot, and it was picked for the third lower day running while
 * Lower A had not been done since 2026-11-17. Each logged day is matched to
 * the session it ran (identifySession), and among the sessions recovery
 * allows, the one done least recently comes first. Volume can still overrule
 * the rotation, but only with a real gap: a recovered muscle *under* its
 * target that the due session does not train at all.
 *
 * Free of AWS SDK imports, like the modules it joins.
 */

/**
 * How much each muscle status argues for training a session that hits it.
 * The volume-only score sums these (see rankSessionsByVolume); the
 * recovery-aware score counts behind muscles instead and uses them only to
 * order the `behind` list.
 */
export const STATUS_WEIGHT: Readonly<Record<VolumeStatus, number>> = {
  under: 2,
  maintenance: 1,
  in_range: 0,
  over: -1,
};

/**
 * Share of a slot's minimum sets kept on an easy day: roughly the one-third
 * cut a deload makes, which holds the muscle while shedding most of the
 * fatigue.
 */
export const EASY_SET_FRACTION = 2 / 3;

/** RPE points taken off the prescription on an easy day. */
export const EASY_RPE_DROP = 1;

/**
 * Minimum whole days between two sessions training the same muscle.
 *
 * Small, low-fatigue muscles are set to a single day: lateral raises are
 * deliberately programmed in nearly every session, and a two-day rule would
 * make every upper day "unrecovered" for shoulders by design.
 */
export interface RecoveryConfig {
  readonly defaultDays: number;
  readonly byMuscle: Readonly<Partial<Record<MuscleGroup, number>>>;
}

export const DEFAULT_RECOVERY: RecoveryConfig = {
  defaultDays: 2,
  byMuscle: { Shoulders: 1, Calves: 1, Forearms: 1, Abs: 1 },
};

/**
 * How far back the log is read for "last trained". Past this a muscle is
 * simply recovered, whatever the recovery minimum, and its daysSince is null.
 */
export const RECOVERY_LOOKBACK_DAYS = 14;

/**
 * A session whose planned sets fall more than this share on unrecovered
 * muscles is ranked below every session that does not.
 */
export const RECOVERY_BLOCK_SHARE = 0.5;

/**
 * How far back the log is read for when each session was last run. Longer
 * than RECOVERY_LOOKBACK_DAYS: a four-session rotation interrupted by travel
 * can leave a session undone for three weeks, and that is exactly the session
 * that is due. Within get_workout_sets' 31-day span, so one read covers both.
 */
export const ROTATION_LOOKBACK_DAYS = 28;

/**
 * - `top`: push day — the top of the prescribed set range, prescribed RPE.
 * - `as_planned`: the prescription unchanged.
 * - `reduced`: fewer sets and/or a lower RPE ceiling than prescribed.
 * - `skip`: leave the slot out today.
 */
export type SlotAction = 'top' | 'as_planned' | 'reduced' | 'skip';

export interface SessionRecovery {
  /**
   * Whole days since each of the session's muscles was last trained, in the
   * owner's time zone; null when not trained within RECOVERY_LOOKBACK_DAYS.
   */
  readonly daysSinceByMuscle: Readonly<Partial<Record<MuscleGroup, number | null>>>;
  /** Share of the session's planned sets (top of each range) on unrecovered muscles, 0-1. */
  readonly unrecoveredSetShare: number;
  /** True when that share exceeds RECOVERY_BLOCK_SHARE; such a session ranks last. */
  readonly recoveryBlocked: boolean;
}

/** Where a session stands in the plan's rotation, from the log. */
export interface SessionRotation {
  /** The last logged day identified as this session; null when none in ROTATION_LOOKBACK_DAYS. */
  readonly lastDone: string | null;
  /** Whole days since `lastDone`; null when it is null. */
  readonly daysSinceDone: number | null;
  /**
   * True for the session the rotation puts first today: the rotation session
   * done least recently among those recovery does not block.
   */
  readonly due: boolean;
}

export interface SessionScore {
  readonly id: string;
  readonly name: string;
  /** How many of the `behind` muscles are also recovered. */
  readonly score: number;
  /** The muscles below their weekly target, with their status, strongest first. */
  readonly behind: readonly { muscle: MuscleGroup; status: VolumeStatus }[];
  readonly bonus: boolean;
  readonly recovery: SessionRecovery;
  readonly rotation: SessionRotation;
}

export interface SlotPrescription {
  readonly order: number;
  readonly options: readonly string[];
  readonly muscle: MuscleGroup;
  /** This muscle's current volume status; null where the plan sets no target. */
  readonly volumeStatus: VolumeStatus | null;
  readonly action: SlotAction;
  /** Sets for today; `planned` is what the menu says, for comparison. */
  readonly sets: Range | null;
  readonly rpe: Range | null;
  readonly reps: Range;
  readonly planned: { readonly sets: Range; readonly rpe: Range | null };
}

export interface ReadinessSummary {
  /** `unavailable` when the readiness read itself failed (e.g. not connected). */
  readonly status: ReadinessStatus | 'unavailable';
  /** The local day readiness judged; null when it could not be read. */
  readonly date: string | null;
  readonly verdict: Verdict | null;
  readonly reasons: readonly string[];
  /** Why readiness is `unavailable`: the shared error shape (tool-error.ts). */
  readonly error?: ToolError;
}

/** A session as the volume-only ranking scores it: no recovery, no rotation. */
export type VolumeSessionScore = Omit<SessionScore, 'recovery' | 'rotation'>;

/** One ranking's answer: which session, the fallbacks, and how hard to run it. */
export interface RankedRecommendation<S extends VolumeSessionScore> {
  /** The session to run; null only when the plan has no sessions at all. */
  readonly session: S | null;
  /** Every other session, best first — the fallbacks if the gym is busy. */
  readonly alternatives: readonly S[];
  /**
   * Today's version of the chosen session, slot by slot. Null while readiness
   * has no verdict: the session is known, how hard to run it is not.
   */
  readonly prescription: readonly SlotPrescription[] | null;
  readonly restSuggested: boolean;
  /** Notes about this ranking; readiness notes are on the recommendation itself. */
  readonly notes: readonly string[];
}

export interface TrainingRecommendation {
  readonly readiness: ReadinessSummary;
  /** Notes that hold for both rankings: readiness, and whether their picks differ. */
  readonly notes: readonly string[];
  /**
   * Ranked on volume status alone. `restSuggested` is true on an easy day when
   * no session trains anything that is behind.
   */
  readonly volumeOnly: RankedRecommendation<VolumeSessionScore>;
  /**
   * Ranked by the plan's rotation within what recovery allows: a session
   * mostly on unrecovered muscles ranks last, and among the rest the rotation
   * session done least recently comes first, unless another trains a recovered
   * muscle under its target that it does not (see rankSessions). `restSuggested` is true on an easy day
   * when nothing is both behind and recovered, and, whatever the verdict,
   * when every session is recovery-blocked.
   */
  readonly recoveryAware: RankedRecommendation<SessionScore>;
}

export interface RecommendationInput {
  readonly readiness: ReadinessSummary;
  readonly volume: readonly Pick<MuscleVolumeRow, 'muscle' | 'status'>[];
  readonly rotation: readonly string[];
  readonly bonusSessions: readonly string[];
  readonly sessions: readonly PlanSession[];
  /** The owner's local date today, YYYY-MM-DD. */
  readonly today: string;
  /** Logged training days, each with the muscles it trained. Order does not matter. */
  readonly trainingDays: readonly TrainingDay[];
  /** Defaults to DEFAULT_RECOVERY. */
  readonly recovery?: RecoveryConfig;
}

export interface TrainingDay {
  /** YYYY-MM-DD, the owner's local date the sets were logged on. */
  readonly date: string;
  readonly muscles: readonly string[];
  /**
   * The exercise names logged that day, used to tell which session it was.
   * Omitted, the day still counts for recovery but not for the rotation.
   */
  readonly exercises?: readonly string[];
}

/** Whole calendar days from `from` to `to`, both YYYY-MM-DD. */
const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * Days since each muscle was last trained, as of `today`. The log carries
 * dates, not times, so this is in whole days: a muscle trained yesterday is 1,
 * today 0. Days after `today` or more than `lookbackDays` before it are
 * ignored; a muscle absent from the result was not trained in that span.
 */
export function daysSinceTrained(
  trainingDays: readonly TrainingDay[],
  today: string,
  lookbackDays: number = RECOVERY_LOOKBACK_DAYS,
): Map<MuscleGroup, number> {
  const since = new Map<MuscleGroup, number>();
  for (const day of trainingDays) {
    const days = daysBetween(day.date, today);
    if (!(days >= 0 && days <= lookbackDays)) continue;
    for (const muscle of day.muscles) {
      if (!(MUSCLE_GROUPS as readonly string[]).includes(muscle)) continue;
      const group = muscle as MuscleGroup;
      const known = since.get(group);
      if (known === undefined || days < known) since.set(group, days);
    }
  }
  return since;
}

const normalizeExercise = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Which of the plan's sessions a logged day ran, or null when nothing it logged
 * is on the menu or two sessions match equally.
 *
 * Each logged exercise that a slot names (case and spacing ignored: the log
 * has "Machine lateral raise" for the menu's "Machine Lateral Raise") votes
 * for the sessions holding it, split between them: Leg Press, only in Lower B,
 * is a whole vote for Lower B; Leg Extension, in both lower sessions, half a
 * vote each. Exercises the menu does not name (hotel substitutes) do not vote.
 */
export function identifySession(exercises: readonly string[], sessions: readonly PlanSession[]): string | null {
  const logged = exercises.filter((name): name is string => typeof name === 'string' && name.trim() !== '');
  const holders = new Map<string, Set<string>>();
  for (const session of sessions) {
    for (const slot of session.exercises) {
      for (const option of slot.options) {
        const key = normalizeExercise(option);
        if (!holders.has(key)) holders.set(key, new Set());
        holders.get(key)!.add(session.id);
      }
    }
  }
  const votes = new Map<string, number>();
  for (const name of new Set(logged.map(normalizeExercise))) {
    const ids = holders.get(name);
    if (!ids) continue;
    for (const id of ids) votes.set(id, (votes.get(id) ?? 0) + 1 / ids.size);
  }
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return null;
  if (ranked.length > 1 && Math.abs(ranked[0][1] - ranked[1][1]) < 1e-9) return null;
  return ranked[0][0];
}

/**
 * The most recent day each session was run, as of `today`, from the days
 * identifySession can place. Days after `today` or more than `lookbackDays`
 * before it are ignored; a session absent from the result was not identified
 * in that span.
 */
export function lastDoneBySession(
  trainingDays: readonly TrainingDay[],
  sessions: readonly PlanSession[],
  today: string,
  lookbackDays: number = ROTATION_LOOKBACK_DAYS,
): Map<string, string> {
  const last = new Map<string, string>();
  for (const day of trainingDays) {
    const days = daysBetween(day.date, today);
    if (!(days >= 0 && days <= lookbackDays) || !day.exercises) continue;
    const id = identifySession(day.exercises, sessions);
    if (id === null) continue;
    const known = last.get(id);
    if (known === undefined || day.date > known) last.set(id, day.date);
  }
  return last;
}

/** What rankSessions needs to follow the rotation; omitted, no session has been done. */
export interface RotationContext {
  /** Session id to the YYYY-MM-DD it was last run (see lastDoneBySession). */
  readonly lastDone: ReadonlyMap<string, string>;
  readonly today: string;
}

const NO_ROTATION_HISTORY: RotationContext = { lastDone: new Map(), today: '1970-01-01' };

export const recoveryDaysFor = (muscle: MuscleGroup, config: RecoveryConfig): number =>
  config.byMuscle[muscle] ?? config.defaultDays;

/** What rankSessions needs to judge recovery; omitted, every muscle counts as rested. */
export interface RecoveryContext {
  readonly daysSince: ReadonlyMap<MuscleGroup, number>;
  readonly config: RecoveryConfig;
}

const NO_HISTORY: RecoveryContext = { daysSince: new Map(), config: DEFAULT_RECOVERY };

/**
 * Ranks every session the plan names: recovery first, then the plan's
 * rotation, then volume. The score is how many of the muscles a session
 * trains are below their weekly target *and* recovered; each muscle counts
 * once per session however many slots hit it.
 *
 * In order:
 *   1. recovery-blocked sessions after all others — more than half of their
 *      planned sets would land on muscles still recovering;
 *   2. the rotation: rotation sessions done least recently first (one not
 *      identified in ROTATION_LOOKBACK_DAYS counts as most overdue), bonus
 *      sessions after them;
 *   3. score, highest first;
 *   4. the more rested session: higher average days since last trained,
 *      weighted by planned sets (a muscle untrained in the lookback counts as
 *      one day past it);
 *   5. rotation order, then bonus sessions.
 *
 * The score does not compete with the rotation directly: it counts muscles,
 * so a session with one more slot outscores its sibling whatever was done
 * last. Volume overrules the rotation only where the due session (the first
 * after steps 1-5) leaves a real gap: a session that is not blocked and
 * trains a recovered muscle *under* its target that the due session does not
 * train at all is moved ahead of it — unless the due session likewise trains
 * one the other does not, when the gaps cancel and the rotation stands.
 */
export function rankSessions(
  sessions: readonly PlanSession[],
  statusOf: ReadonlyMap<MuscleGroup, VolumeStatus>,
  rotation: readonly string[],
  bonusSessions: readonly string[],
  recovery: RecoveryContext = NO_HISTORY,
  history: RotationContext = NO_ROTATION_HISTORY,
): SessionScore[] {
  const order = [...rotation, ...bonusSessions.filter((id) => !rotation.includes(id))];
  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i === -1 ? order.length : i;
  };
  const recovered = (muscle: MuscleGroup) => {
    const days = recovery.daysSince.get(muscle);
    return days === undefined || days >= recoveryDaysFor(muscle, recovery.config);
  };

  /** Higher is more overdue; bonus and unknown sessions are never due by rotation. */
  const overdue = (id: string): number => {
    if (!rotation.includes(id)) return -1;
    const date = history.lastDone.get(id);
    return date === undefined ? Number.POSITIVE_INFINITY : daysBetween(date, history.today);
  };

  const base = sessions
    .map((session) => {
      const muscles = [...new Set(session.exercises.map((e) => e.muscle))];
      const behind = muscles
        .map((muscle) => ({ muscle, status: statusOf.get(muscle) }))
        .filter((m): m is { muscle: MuscleGroup; status: VolumeStatus } => m.status !== undefined)
        .filter((m) => STATUS_WEIGHT[m.status] > 0)
        .sort((a, b) => STATUS_WEIGHT[b.status] - STATUS_WEIGHT[a.status]);
      const score = behind.filter((m) => recovered(m.muscle)).length;

      let plannedSets = 0;
      let unrecoveredSets = 0;
      let restedSetDays = 0;
      for (const slot of session.exercises) {
        plannedSets += slot.sets.max;
        if (!recovered(slot.muscle)) unrecoveredSets += slot.sets.max;
        restedSetDays += slot.sets.max * (recovery.daysSince.get(slot.muscle) ?? RECOVERY_LOOKBACK_DAYS + 1);
      }
      const unrecoveredSetShare = plannedSets > 0 ? unrecoveredSets / plannedSets : 0;
      const lastDone = history.lastDone.get(session.id) ?? null;

      return {
        id: session.id,
        name: session.name,
        score,
        behind,
        bonus: bonusSessions.includes(session.id) && !rotation.includes(session.id),
        recovery: {
          daysSinceByMuscle: Object.fromEntries(
            muscles.map((muscle) => [muscle, recovery.daysSince.get(muscle) ?? null]),
          ),
          unrecoveredSetShare: Math.round(unrecoveredSetShare * 100) / 100,
          recoveryBlocked: unrecoveredSetShare > RECOVERY_BLOCK_SHARE,
        },
        rotation: {
          lastDone,
          daysSinceDone: lastDone === null ? null : daysBetween(lastDone, history.today),
          due: false,
        },
        muscles,
        rested: plannedSets > 0 ? restedSetDays / plannedSets : 0,
        overdue: overdue(session.id),
      };
    })
    .sort(
      (a, b) =>
        Number(a.recovery.recoveryBlocked) - Number(b.recovery.recoveryBlocked) ||
        compareOverdue(b.overdue, a.overdue) ||
        b.score - a.score ||
        b.rested - a.rested ||
        rank(a.id) - rank(b.id),
    );

  const [first] = base;
  const due = first && !first.recovery.recoveryBlocked && rotation.includes(first.id) ? first : undefined;
  /** Recovered muscles under target that `a` trains and `b` does not. */
  const underOnlyIn = (a: (typeof base)[number], b: (typeof base)[number]): MuscleGroup[] =>
    a.behind
      .filter((m) => m.status === 'under' && recovered(m.muscle) && !b.muscles.includes(m.muscle))
      .map((m) => m.muscle);
  // One-sided: if the due session has an under muscle of its own that the
  // other lacks, the two gaps cancel and the rotation stands.
  const promoted = due
    ? base.filter(
        (s) =>
          s !== due &&
          !s.recovery.recoveryBlocked &&
          underOnlyIn(s, due).length > 0 &&
          underOnlyIn(due, s).length === 0,
      )
    : [];
  const ordered = [...promoted, ...base.filter((s) => !promoted.includes(s))];

  return ordered.map(({ rested: _rested, overdue: _overdue, muscles: _muscles, ...score }) => ({
    ...score,
    rotation: { ...score.rotation, due: score.id === due?.id },
  }));
}

/** Compares two overdue values where both may be Infinity (never seen). */
const compareOverdue = (a: number, b: number): number => (a === b ? 0 : a > b ? 1 : -1);

/**
 * The volume-only ranking, which ignores recovery: each session scored by the status
 * of the muscles it trains (STATUS_WEIGHT: under +2, maintenance +1, in range
 * 0, over -1), each muscle counted once however many slots hit it, ties going
 * to rotation order, then bonus sessions.
 */
export function rankSessionsByVolume(
  sessions: readonly PlanSession[],
  statusOf: ReadonlyMap<MuscleGroup, VolumeStatus>,
  rotation: readonly string[],
  bonusSessions: readonly string[],
): VolumeSessionScore[] {
  const order = [...rotation, ...bonusSessions.filter((id) => !rotation.includes(id))];
  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i === -1 ? order.length : i;
  };

  return sessions
    .map((session) => {
      const muscles = [...new Set(session.exercises.map((e) => e.muscle))];
      const judged = muscles
        .map((muscle) => ({ muscle, status: statusOf.get(muscle) }))
        .filter((m): m is { muscle: MuscleGroup; status: VolumeStatus } => m.status !== undefined);
      const score = judged.reduce((total, m) => total + STATUS_WEIGHT[m.status], 0);
      const behind = judged
        .filter((m) => STATUS_WEIGHT[m.status] > 0)
        .sort((a, b) => STATUS_WEIGHT[b.status] - STATUS_WEIGHT[a.status]);
      return {
        id: session.id,
        name: session.name,
        score,
        behind,
        bonus: bonusSessions.includes(session.id) && !rotation.includes(session.id),
      };
    })
    .sort((a, b) => b.score - a.score || rank(a.id) - rank(b.id));
}

const dayWord = (n: number) => (n === 1 ? '1 day ago' : n === 0 ? 'today' : `${n} days ago`);

/**
 * One note per session the recovery rules moved down: compared with the same
 * ranking made with every muscle treated as rested, any session now further
 * down lost its place to recovery and nothing else.
 */
function recoveryNotes(
  ranked: readonly SessionScore[],
  ignoringRecovery: readonly SessionScore[],
  daysSince: ReadonlyMap<MuscleGroup, number>,
  config: RecoveryConfig,
): string[] {
  const ordinal = (n: number) => {
    const suffix = n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th';
    return `${n}${suffix}`;
  };
  return ranked.flatMap((session, now) => {
    const before = ignoringRecovery.findIndex((s) => s.id === session.id);
    if (now <= before) return [];
    const unrecovered = Object.keys(session.recovery.daysSinceByMuscle)
      .map((m) => m as MuscleGroup)
      .filter((m) => {
        const days = daysSince.get(m);
        return days !== undefined && days < recoveryDaysFor(m, config);
      })
      .map((m) => `${m} (trained ${dayWord(daysSince.get(m)!)}, needs ${recoveryDaysFor(m, config)})`);
    const why = session.recovery.recoveryBlocked
      ? `recovery-blocked: ${Math.round(session.recovery.unrecoveredSetShare * 100)}% of its planned sets would hit muscles still recovering`
      : unrecovered.length > 0
        ? 'behind muscles that have not recovered do not count toward its score'
        : 'muscles still recovering changed which session the rotation or volume puts first';
    const detail = unrecovered.length > 0 ? ` Not yet recovered: ${unrecovered.join(', ')}.` : '';
    return [`${session.name} moved down from ${ordinal(before + 1)} to ${ordinal(now + 1)} for recovery (${why}).${detail}`];
  });
}

/**
 * What the rotation said, and where volume overruled it: one note naming the
 * due session and when it, and the session ranked ahead of it if any, was
 * last done.
 */
function rotationNotes(ranked: readonly SessionScore[], config: RecoveryConfig): string[] {
  const due = ranked.find((s) => s.rotation.due);
  if (!due) return [];
  const when = (s: SessionScore) =>
    s.rotation.lastDone === null
      ? `not done in the last ${ROTATION_LOOKBACK_DAYS} days`
      : `last done ${s.rotation.lastDone} (${dayWord(s.rotation.daysSinceDone!)})`;
  const notes = [`Rotation: ${due.name} is due, ${when(due)}.`];
  const best = ranked[0];
  if (best.id !== due.id) {
    const gap = best.behind
      .filter((m) => {
        const days = best.recovery.daysSinceByMuscle[m.muscle];
        const rested = days === null || days === undefined || days >= recoveryDaysFor(m.muscle, config);
        return m.status === 'under' && rested && !(m.muscle in due.recovery.daysSinceByMuscle);
      })
      .map((m) => m.muscle);
    notes.push(
      `${best.name} (${when(best)}) is ranked ahead of it: it trains ${gap.join(', ')}, under its weekly target, which ${due.name} does not train.`,
    );
  }
  return notes;
}

/** One slot, adjusted for the day's verdict and its own muscle's status. */
export function prescribeSlot(
  slot: PlanExercise,
  verdict: Verdict,
  volumeStatus: VolumeStatus | null,
): SlotPrescription {
  const base = {
    order: slot.order,
    options: slot.options,
    muscle: slot.muscle,
    volumeStatus,
    reps: slot.reps,
    planned: { sets: slot.sets, rpe: slot.rpe },
  };
  const exact = (n: number): Range => ({ min: n, max: n });

  // A muscle already over its weekly target gains nothing from more today. On
  // an easy day it is the first thing to drop; otherwise it is held to the
  // bottom of its range.
  if (volumeStatus === 'over') {
    if (verdict === 'easy') return { ...base, action: 'skip', sets: null, rpe: null };
    const sets = exact(slot.sets.min);
    const unchanged = slot.sets.min === slot.sets.max;
    return { ...base, action: unchanged ? 'as_planned' : 'reduced', sets, rpe: slot.rpe };
  }

  switch (verdict) {
    case 'push':
      return {
        ...base,
        action: slot.sets.min === slot.sets.max ? 'as_planned' : 'top',
        sets: exact(slot.sets.max),
        rpe: slot.rpe,
      };
    case 'normal':
      return { ...base, action: 'as_planned', sets: slot.sets, rpe: slot.rpe };
    case 'easy': {
      const sets = exact(Math.max(1, Math.round(slot.sets.min * EASY_SET_FRACTION)));
      const rpe = slot.rpe && {
        min: Math.max(1, slot.rpe.min - EASY_RPE_DROP),
        max: Math.max(1, slot.rpe.max - EASY_RPE_DROP),
      };
      return { ...base, action: 'reduced', sets, rpe };
    }
  }
}

export function recommendTraining(input: RecommendationInput): TrainingRecommendation {
  const statusOf = new Map(input.volume.map((row) => [row.muscle, row.status] as const));
  const verdict = input.readiness.status === 'ready' ? input.readiness.verdict : null;
  const prescribe = (id: string) => {
    const session = input.sessions.find((s) => s.id === id)!;
    return verdict
      ? [...session.exercises]
          .sort((a, b) => a.order - b.order)
          .map((slot) => prescribeSlot(slot, verdict, statusOf.get(slot.muscle) ?? null))
      : null;
  };

  const volumeOnly = recommendByVolume(input, statusOf, verdict, prescribe);
  const recoveryAware = recommendWithRecovery(input, statusOf, verdict, prescribe);
  const notes: string[] = [];

  if (!volumeOnly.session) {
    return { readiness: input.readiness, notes: ['The plan has no sessions.'], volumeOnly, recoveryAware };
  }
  if (!verdict) {
    notes.push(
      input.readiness.status === 'unavailable'
        ? 'Readiness could not be read, so only the session is recommended; run it as planned or decide intensity by feel.'
        : 'Readiness has no verdict yet (see readiness.status), so only the session is recommended. Ask again once the watch has synced for today\'s intensity.',
    );
  }
  if (recoveryAware.session && recoveryAware.session.id !== volumeOnly.session.id) {
    notes.push(
      `The rankings disagree: volumeOnly picks ${volumeOnly.session.name}, recoveryAware picks ${recoveryAware.session.name}.`,
    );
  }

  return { readiness: input.readiness, notes, volumeOnly, recoveryAware };
}

/** The `volumeOnly` half of the answer. */
function recommendByVolume(
  input: RecommendationInput,
  statusOf: ReadonlyMap<MuscleGroup, VolumeStatus>,
  verdict: Verdict | null,
  prescribe: (id: string) => SlotPrescription[] | null,
): RankedRecommendation<VolumeSessionScore> {
  const [best, ...alternatives] = rankSessionsByVolume(input.sessions, statusOf, input.rotation, input.bonusSessions);
  if (!best) {
    return { session: null, alternatives: [], prescription: null, restSuggested: false, notes: [] };
  }

  const notes: string[] = [];
  if (best.score <= 0) {
    notes.push('Nothing any session trains is behind its weekly target; the top session is simply the least over.');
  }
  const restSuggested = verdict === 'easy' && best.score <= 0;
  if (restSuggested) {
    notes.push('Easy day with nothing behind: a rest day costs no progress. If you train anyway, run the session below.');
  }

  return { session: best, alternatives, prescription: prescribe(best.id), restSuggested, notes };
}

/** The `recoveryAware` half of the answer. */
function recommendWithRecovery(
  input: RecommendationInput,
  statusOf: ReadonlyMap<MuscleGroup, VolumeStatus>,
  verdict: Verdict | null,
  prescribe: (id: string) => SlotPrescription[] | null,
): RankedRecommendation<SessionScore> {
  const config = input.recovery ?? DEFAULT_RECOVERY;
  const daysSince = daysSinceTrained(input.trainingDays, input.today);
  const history: RotationContext = {
    lastDone: lastDoneBySession(input.trainingDays, input.sessions, input.today),
    today: input.today,
  };
  const ranked = rankSessions(input.sessions, statusOf, input.rotation, input.bonusSessions, { daysSince, config }, history);
  const [best, ...alternatives] = ranked;
  if (!best) {
    return { session: null, alternatives: [], prescription: null, restSuggested: false, notes: [] };
  }

  const notes = [
    ...rotationNotes(ranked, config),
    ...recoveryNotes(
      ranked,
      rankSessions(input.sessions, statusOf, input.rotation, input.bonusSessions, NO_HISTORY, history),
      daysSince,
      config,
    ),
  ];
  const allBlocked = ranked.every((s) => s.recovery.recoveryBlocked);
  const easyAndNothingBehind = verdict === 'easy' && best.score <= 0;
  if (allBlocked) {
    notes.push('Every session would put most of its sets on muscles still recovering: rest today. If you train anyway, run the session below.');
  } else if (easyAndNothingBehind) {
    notes.push('Easy day with nothing both behind and recovered: a rest day costs no progress. If you train anyway, run the session below.');
  } else if (best.score <= 0) {
    notes.push('Nothing any session trains is both behind its weekly target and recovered; the top session is simply the most rested.');
  }

  return {
    session: best,
    alternatives,
    prescription: prescribe(best.id),
    restSuggested: allBlocked || easyAndNothingBehind,
    notes,
  };
}
