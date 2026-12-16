import { assignSetKeys, type WorkoutSet } from './workout-schema';

/**
 * Removes stored workout sets that a re-import no longer contains.
 *
 * The sets table is upsert-only from the importer's side: BatchWrite can add or
 * overwrite a set, but a set renamed or deleted in the app keeps its old key
 * (`<exercise>#<setNo>`) and lingers. The summaries never see it, because they
 * are rebuilt from the file and pruned (deleteStaleRows in workout-ingest.ts),
 * so only the per-set records go stale: a day reads 26 sets in the rollup and
 * 29 in get_workout_sets.
 *
 * The prune is deliberately narrow:
 * - It runs only after the new sets were written, and only for dates the file
 *   contains. A date absent from the file is never touched, so a partial export
 *   cannot wipe history (and a whole deleted workout stays, a known gap).
 * - By default only the most recent dates in the file are checked (one Query
 *   each); the full history is ~780 dates and old sessions rarely change.
 * - A date with a row that failed validation is skipped: that set did not
 *   disappear from the app, it just failed to parse this time.
 * - Only items shaped like a workout set are candidates, whatever else might
 *   one day share the date partition.
 * - The expected keys come from assignSetKeys, the function the importer writes
 *   with, so the occurrence suffix (`#2`) for a repeated set number matches.
 * - More stale sets than the limit means something is off (a broken export, a
 *   key change): nothing is deleted and the report says so.
 * Deletes are by key, so running the same import again finds nothing and is a
 * no-op.
 */

export type PruneMode = 'apply' | 'dry-run' | 'off';

export interface PruneOptions {
  mode: PruneMode;
  /**
   * Only dates within this many days of the latest date in the file are
   * checked. Null checks every date in the file.
   */
  lookbackDays: number | null;
  /** Above this many stale sets, nothing is deleted. */
  maxDeletes: number;
}

export const DEFAULT_PRUNE_OPTIONS: PruneOptions = {
  mode: 'apply',
  lookbackDays: 60,
  maxDeletes: 50,
};

/** A stored item as the prune reads it: the key plus what identifies a set. */
export interface StoredItem {
  sk: string;
  [attribute: string]: unknown;
}

export interface StaleSet {
  date: string;
  sk: string;
  exercise: string;
  setNo: number;
  weight?: number;
  reps?: number;
}

/** The two table operations the prune needs; workout-ingest.ts backs them with DynamoDB. */
export interface SetStore {
  /** Every item stored under one date partition. */
  queryDate(date: string): Promise<StoredItem[]>;
  deleteSets(keys: readonly { date: string; sk: string }[]): Promise<void>;
}

export type PruneStatus =
  | 'off'
  | 'no-sets'
  | 'nothing-stale'
  | 'dry-run'
  | 'limit-exceeded'
  | 'deleted';

export interface PruneResult {
  status: PruneStatus;
  mode: PruneMode;
  /** Dates actually queried. */
  checkedDates: string[];
  /** Dates in the window left alone because a row on them failed validation. */
  protectedDates: string[];
  /** Stale sets found, sorted by date then key. Deleted only when status is 'deleted'. */
  stale: StaleSet[];
  maxDeletes: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const QUERY_CONCURRENCY = 5;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True only for an item written by the importer as a set: it names an exercise
 * and a whole set number, and its sort key is exactly the key assignSetKeys
 * gives that pair (`<exercise>#<setNo>`, optionally `#<occurrence>`). Anything
 * else under the same date is not ours to delete.
 */
export function isWorkoutSetItem(item: StoredItem): boolean {
  const { sk, exercise, setNo } = item;
  if (typeof sk !== 'string' || typeof exercise !== 'string' || exercise.length === 0) return false;
  if (typeof setNo !== 'number' || !Number.isInteger(setNo) || setNo < 1) return false;
  return new RegExp(`^${escapeRegExp(exercise)}#${setNo}(#[2-9]|#[1-9]\\d+)?$`).test(sk);
}

/**
 * The file's dates to check, newest first: those within `lookbackDays` of the
 * file's latest date (all of them when null), less any with a skipped row.
 * The window is anchored on the file, not the clock, so an older export still
 * checks its own most recent sessions.
 */
export function datesToCheck(
  fileDates: Iterable<string>,
  lookbackDays: number | null,
  skippedDates: ReadonlySet<string> = new Set(),
): { check: string[]; protectedDates: string[] } {
  const dates = [...new Set(fileDates)].filter((d) => DATE_RE.test(d)).sort().reverse();
  if (dates.length === 0) return { check: [], protectedDates: [] };
  let inWindow = dates;
  if (lookbackDays !== null) {
    const cutoff = new Date(`${dates[0]}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - lookbackDays);
    const from = cutoff.toISOString().slice(0, 10);
    inWindow = dates.filter((d) => d >= from);
  }
  return {
    check: inWindow.filter((d) => !skippedDates.has(d)),
    protectedDates: inWindow.filter((d) => skippedDates.has(d)),
  };
}

/**
 * Finds, and in 'apply' mode deletes, stored sets on the checked dates that the
 * file does not contain. Call only after the file's sets have been written.
 */
export async function pruneStaleSets(
  store: SetStore,
  sets: readonly WorkoutSet[],
  options: PruneOptions,
  skippedDates: ReadonlySet<string> = new Set(),
): Promise<PruneResult> {
  const base = { mode: options.mode, maxDeletes: options.maxDeletes };
  if (options.mode === 'off') {
    return { ...base, status: 'off', checkedDates: [], protectedDates: [], stale: [] };
  }
  // An empty or unparseable file must never read as "everything was deleted".
  if (sets.length === 0) {
    return { ...base, status: 'no-sets', checkedDates: [], protectedDates: [], stale: [] };
  }

  // The keys exactly as the importer just wrote them.
  const expected = new Map<string, Set<string>>();
  for (const s of assignSetKeys(sets)) {
    let keys = expected.get(s.date);
    if (!keys) expected.set(s.date, (keys = new Set()));
    keys.add(s.sk);
  }

  const { check, protectedDates } = datesToCheck(expected.keys(), options.lookbackDays, skippedDates);

  const stale: StaleSet[] = [];
  for (let i = 0; i < check.length; i += QUERY_CONCURRENCY) {
    const batch = check.slice(i, i + QUERY_CONCURRENCY);
    const stored = await Promise.all(batch.map((date) => store.queryDate(date)));
    batch.forEach((date, j) => {
      const keep = expected.get(date)!;
      for (const item of stored[j]) {
        if (keep.has(item.sk) || !isWorkoutSetItem(item)) continue;
        stale.push({
          date,
          sk: item.sk,
          exercise: item.exercise as string,
          setNo: item.setNo as number,
          weight: typeof item.weight === 'number' ? item.weight : undefined,
          reps: typeof item.reps === 'number' ? item.reps : undefined,
        });
      }
    });
  }
  stale.sort((a, b) => (a.date === b.date ? a.sk.localeCompare(b.sk) : a.date.localeCompare(b.date)));

  const result = { ...base, checkedDates: check, protectedDates, stale };
  if (stale.length === 0) return { ...result, status: 'nothing-stale' };
  if (stale.length > options.maxDeletes) return { ...result, status: 'limit-exceeded' };
  if (options.mode === 'dry-run') return { ...result, status: 'dry-run' };

  await store.deleteSets(stale.map(({ date, sk }) => ({ date, sk })));
  return { ...result, status: 'deleted' };
}

const describeSet = (s: StaleSet): string =>
  `${s.date}  ${s.sk}${s.weight !== undefined && s.reps !== undefined ? `  (${s.weight} x ${s.reps})` : ''}`;

/** Lines listing stale sets one per line, capped so a runaway result stays readable. */
export function staleSetLines(stale: readonly StaleSet[], max = 60): string[] {
  const lines = stale.slice(0, max).map(describeSet);
  if (stale.length > max) lines.push(`… and ${stale.length - max} more`);
  return lines;
}

/** One-line headline for the log and the import report. */
export function pruneSummary(result: PruneResult): string {
  const n = result.stale.length;
  const scope = `${result.checkedDates.length} date(s) checked`;
  switch (result.status) {
    case 'off':
      return 'Stale-set cleanup is turned off.';
    case 'no-sets':
      return 'Stale-set cleanup skipped: the file had no valid sets.';
    case 'nothing-stale':
      return `No stale sets (${scope}).`;
    case 'dry-run':
      return `Dry run: ${n} stale set(s) would be deleted (${scope}).`;
    case 'limit-exceeded':
      return `Nothing deleted: ${n} stale set(s) found, over the limit of ${result.maxDeletes} (${scope}). Check the export, or raise SET_PRUNE_MAX_DELETES.`;
    case 'deleted':
      return `Deleted ${n} stale set(s) (${scope}).`;
  }
}

/** The report section: headline, protected dates, and the sets themselves. */
export function pruneReportLines(result: PruneResult): string[] {
  const lines = ['', '— Stale sets —', pruneSummary(result)];
  if (result.protectedDates.length) {
    lines.push(`Not checked (a row failed to parse): ${result.protectedDates.join(', ')}`);
  }
  lines.push(...staleSetLines(result.stale));
  return lines;
}

/** Reads the three SET_PRUNE_* settings, falling back to the safe choice on a bad value. */
export function pruneOptionsFromEnv(env: Record<string, string | undefined>): PruneOptions {
  const rawMode = env.SET_PRUNE_MODE?.trim().toLowerCase();
  // An unrecognised mode should not silently delete: treat it as a dry run.
  const mode: PruneMode =
    rawMode === undefined || rawMode === ''
      ? DEFAULT_PRUNE_OPTIONS.mode
      : rawMode === 'apply' || rawMode === 'dry-run' || rawMode === 'off'
        ? rawMode
        : 'dry-run';

  const rawLookback = env.SET_PRUNE_LOOKBACK_DAYS?.trim().toLowerCase();
  let lookbackDays = DEFAULT_PRUNE_OPTIONS.lookbackDays;
  if (rawLookback === 'all') lookbackDays = null;
  else if (rawLookback && /^\d+$/.test(rawLookback)) lookbackDays = Number(rawLookback);

  const rawMax = env.SET_PRUNE_MAX_DELETES?.trim();
  const maxDeletes =
    rawMax && /^\d+$/.test(rawMax) ? Number(rawMax) : DEFAULT_PRUNE_OPTIONS.maxDeletes;

  return { mode, lookbackDays, maxDeletes };
}
