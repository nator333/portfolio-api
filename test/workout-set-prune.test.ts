import { assignSetKeys, parseWorkoutRows, type WorkoutSet } from '../lambda/workout-schema';
import {
  datesToCheck,
  isWorkoutSetItem,
  pruneOptionsFromEnv,
  pruneReportLines,
  pruneStaleSets,
  type PruneOptions,
  type SetStore,
  type StoredItem,
} from '../lambda/workout-set-prune';

const row = (date: string, exercise: string, set: number | string, weight: number | string, reps: number) => ({
  Date: date,
  'Exercise Name': exercise,
  Set: String(set),
  'Weight/Distance': String(weight),
  'Reps/Time': String(reps),
  Notes: '',
});

/** The table, keyed by date then sk; writes and deletes behave as DynamoDB's would. */
class MemoryStore implements SetStore {
  readonly days = new Map<string, Map<string, StoredItem>>();
  queries: string[] = [];
  deleteCalls = 0;

  /** What writeSets does: upsert each set under its assigned key. */
  write(sets: readonly WorkoutSet[]): void {
    for (const s of assignSetKeys(sets)) this.put(s.date, { ...s });
  }

  put(date: string, item: StoredItem): void {
    if (!this.days.has(date)) this.days.set(date, new Map());
    this.days.get(date)!.set(item.sk, item);
  }

  keys(date: string): string[] {
    return [...(this.days.get(date)?.keys() ?? [])].sort();
  }

  async queryDate(date: string): Promise<StoredItem[]> {
    this.queries.push(date);
    return [...(this.days.get(date)?.values() ?? [])];
  }

  async deleteSets(keys: readonly { date: string; sk: string }[]): Promise<void> {
    this.deleteCalls += 1;
    for (const { date, sk } of keys) this.days.get(date)?.delete(sk);
  }
}

const APPLY: PruneOptions = { mode: 'apply', lookbackDays: 60, maxDeletes: 50 };

/** Parse, write, prune: the importer's order. */
async function importFile(store: MemoryStore, rows: Record<string, string>[], options = APPLY) {
  const { sets, skippedDates } = parseWorkoutRows(rows);
  store.write(sets);
  return pruneStaleSets(store, sets, options, skippedDates);
}

const DAY = '2026-12-15';
const legDay = (shrugName: string, shrugWeight: number) => [
  row(DAY, 'Belt squat', 1, 225, 3),
  row(DAY, 'Belt squat', 2, 245, 11),
  row(DAY, shrugName, 1, shrugWeight, 12),
  row(DAY, shrugName, 2, shrugWeight, 12),
  row(DAY, shrugName, 3, shrugWeight, 13),
];
// Older history that also uses the old name, and must survive.
const history = [
  row('2026-10-13', 'Seated DB shrug', 1, 100, 12),
  row('2026-10-22', 'Seated DB shrug', 1, 100, 12),
  row('2026-11-08', 'Seated DB shrug', 1, 100, 12),
];

describe('pruneStaleSets', () => {
  test('a renamed exercise drops the old keys on that date only', async () => {
    const store = new MemoryStore();
    await importFile(store, [...history, ...legDay('Seated DB shrug', 100)]);

    const result = await importFile(store, [...history, ...legDay('Seated dumbbell shrug', 50)]);

    expect(result.status).toBe('deleted');
    expect(result.stale.map((s) => `${s.date} ${s.sk}`)).toEqual([
      `${DAY} Seated DB shrug#1`,
      `${DAY} Seated DB shrug#2`,
      `${DAY} Seated DB shrug#3`,
    ]);
    expect(store.keys(DAY)).toEqual([
      'Belt squat#1',
      'Belt squat#2',
      'Seated dumbbell shrug#1',
      'Seated dumbbell shrug#2',
      'Seated dumbbell shrug#3',
    ]);
    // The earlier sessions under the old name are real history.
    for (const date of ['2026-10-13', '2026-10-22', '2026-11-08']) {
      expect(store.keys(date)).toEqual(['Seated DB shrug#1']);
    }
  });

  test('a removed set is deleted', async () => {
    const store = new MemoryStore();
    await importFile(store, legDay('Seated DB shrug', 100));

    const result = await importFile(store, legDay('Seated DB shrug', 100).slice(0, 4));

    expect(result.stale.map((s) => s.sk)).toEqual(['Seated DB shrug#3']);
    expect(store.keys(DAY)).not.toContain('Seated DB shrug#3');
    expect(store.keys(DAY)).toHaveLength(4);
  });

  test('a date missing from the file is never read or touched', async () => {
    const store = new MemoryStore();
    await importFile(store, [...history, ...legDay('Seated DB shrug', 100)]);

    // A partial export: only the latest day.
    const result = await importFile(store, legDay('Seated DB shrug', 100));

    expect(result.status).toBe('nothing-stale');
    expect(store.queries).not.toContain('2026-10-13');
    expect(store.keys('2026-10-13')).toEqual(['Seated DB shrug#1']);
    expect(store.keys('2026-11-08')).toEqual(['Seated DB shrug#1']);
  });

  test('an empty or unparseable file deletes nothing and reads nothing', async () => {
    const store = new MemoryStore();
    await importFile(store, legDay('Seated DB shrug', 100));
    store.queries = [];

    const empty = await importFile(store, []);
    const garbage = await importFile(store, [row(DAY, 'Belt squat', 'x', 'y', 3)]);

    expect(empty.status).toBe('no-sets');
    expect(garbage.status).toBe('no-sets');
    expect(store.queries).toEqual([]);
    expect(store.deleteCalls).toBe(0);
    expect(store.keys(DAY)).toHaveLength(5);
  });

  test('a date with a row that failed to parse is left alone', async () => {
    const store = new MemoryStore();
    await importFile(store, legDay('Seated DB shrug', 100));

    // Shrug set 3 is still in the app; its row just failed validation this time.
    const rows = legDay('Seated DB shrug', 100);
    rows[4] = row(DAY, 'Seated DB shrug', 3, 'n/a', 13);
    const result = await importFile(store, rows);

    expect(result.protectedDates).toEqual([DAY]);
    expect(result.checkedDates).toEqual([]);
    expect(store.keys(DAY)).toContain('Seated DB shrug#3');
  });

  test('over the limit, nothing is deleted and the report says so', async () => {
    const store = new MemoryStore();
    await importFile(store, legDay('Seated DB shrug', 100));

    const result = await importFile(store, legDay('Seated dumbbell shrug', 50), { ...APPLY, maxDeletes: 2 });

    expect(result.status).toBe('limit-exceeded');
    expect(result.stale).toHaveLength(3);
    expect(store.deleteCalls).toBe(0);
    expect(store.keys(DAY)).toContain('Seated DB shrug#1');
    expect(pruneReportLines(result).join('\n')).toMatch(/Nothing deleted: 3 stale set\(s\) found, over the limit of 2/);
  });

  test('a dry run lists what would go and deletes nothing', async () => {
    const store = new MemoryStore();
    await importFile(store, legDay('Seated DB shrug', 100));

    const result = await importFile(store, legDay('Seated dumbbell shrug', 50), { ...APPLY, mode: 'dry-run' });

    expect(result.status).toBe('dry-run');
    expect(result.stale.map((s) => s.sk)).toEqual(['Seated DB shrug#1', 'Seated DB shrug#2', 'Seated DB shrug#3']);
    expect(store.deleteCalls).toBe(0);
    expect(store.keys(DAY)).toHaveLength(8);
    const report = pruneReportLines(result).join('\n');
    expect(report).toContain('Dry run: 3 stale set(s) would be deleted');
    expect(report).toContain(`${DAY}  Seated DB shrug#1  (100 x 12)`);
  });

  test('importing the same file twice is safe', async () => {
    const store = new MemoryStore();
    const before = [...history, ...legDay('Seated DB shrug', 100)];
    const after = [...history, ...legDay('Seated dumbbell shrug', 50)];
    await importFile(store, before);

    const first = await importFile(store, after);
    const snapshot = JSON.stringify([...store.days].map(([d, m]) => [d, [...m.keys()].sort()]));
    const second = await importFile(store, after);

    expect(first.stale).toHaveLength(3);
    expect(second.status).toBe('nothing-stale');
    expect(store.deleteCalls).toBe(1);
    expect(JSON.stringify([...store.days].map(([d, m]) => [d, [...m.keys()].sort()]))).toBe(snapshot);
  });

  test('expected keys follow assignSetKeys, occurrence suffix included', async () => {
    const store = new MemoryStore();
    // Two "Set 1" rows on one day: stored as #1 and #1#2.
    const rows = [row(DAY, 'Bench Press', 1, 130, 10), row(DAY, 'Bench Press', 1, 140, 5)];
    await importFile(store, rows);
    expect(store.keys(DAY)).toEqual(['Bench Press#1', 'Bench Press#1#2']);

    const again = await importFile(store, rows);
    expect(again.status).toBe('nothing-stale');

    const result = await importFile(store, rows.slice(0, 1));
    expect(result.stale.map((s) => s.sk)).toEqual(['Bench Press#1#2']);
  });

  test('items that are not workout sets are never deleted', async () => {
    const store = new MemoryStore();
    await importFile(store, legDay('Seated DB shrug', 100));
    store.put(DAY, { sk: 'NOTE#2026-12-15', text: 'felt strong' });
    store.put(DAY, { sk: 'Belt squat#9', exercise: 'Leg Press', setNo: 9 });

    const result = await importFile(store, legDay('Seated DB shrug', 100));

    expect(result.status).toBe('nothing-stale');
    expect(store.keys(DAY)).toContain('NOTE#2026-12-15');
    expect(store.keys(DAY)).toContain('Belt squat#9');
  });

  test('only dates inside the lookback window are queried', async () => {
    const store = new MemoryStore();
    const rows = [...history, ...legDay('Seated DB shrug', 100)];
    await importFile(store, rows);
    store.queries = [];

    await importFile(store, rows, { ...APPLY, lookbackDays: 40 });
    expect(store.queries.sort()).toEqual(['2026-11-08', DAY]);

    store.queries = [];
    await importFile(store, rows, { ...APPLY, lookbackDays: null });
    expect(store.queries).toHaveLength(4);
  });

  test('off skips the check entirely', async () => {
    const store = new MemoryStore();
    await importFile(store, legDay('Seated DB shrug', 100));
    store.queries = [];
    const result = await importFile(store, legDay('Seated dumbbell shrug', 50), { ...APPLY, mode: 'off' });
    expect(result.status).toBe('off');
    expect(store.queries).toEqual([]);
  });
});

describe('isWorkoutSetItem', () => {
  test.each([
    [{ sk: 'Bench Press#1', exercise: 'Bench Press', setNo: 1 }, true],
    [{ sk: 'Bench Press#1#2', exercise: 'Bench Press', setNo: 1 }, true],
    [{ sk: 'Cable (low)#3', exercise: 'Cable (low)', setNo: 3 }, true],
    [{ sk: 'Bench Press#1#1', exercise: 'Bench Press', setNo: 1 }, false],
    [{ sk: 'Bench Press#2', exercise: 'Bench Press', setNo: 1 }, false],
    [{ sk: 'Bench Press#1', exercise: 'Bench Press' }, false],
    [{ sk: 'META', kind: 'note' }, false],
  ])('%j -> %s', (item, expected) => {
    expect(isWorkoutSetItem(item as StoredItem)).toBe(expected);
  });
});

describe('datesToCheck', () => {
  test('anchors the window on the file, newest first, minus protected dates', () => {
    const result = datesToCheck(
      ['2026-01-01', '2026-12-01', '2026-12-15', '2026-12-10'],
      14,
      new Set(['2026-12-10']),
    );
    expect(result).toEqual({ check: ['2026-12-15', '2026-12-01'], protectedDates: ['2026-12-10'] });
  });
});

describe('pruneOptionsFromEnv', () => {
  test('defaults', () => {
    expect(pruneOptionsFromEnv({})).toEqual({ mode: 'apply', lookbackDays: 60, maxDeletes: 50 });
  });
  test('explicit values', () => {
    expect(
      pruneOptionsFromEnv({ SET_PRUNE_MODE: 'dry-run', SET_PRUNE_LOOKBACK_DAYS: 'all', SET_PRUNE_MAX_DELETES: '10' }),
    ).toEqual({ mode: 'dry-run', lookbackDays: null, maxDeletes: 10 });
  });
  test('an unrecognised mode falls back to a dry run, not a delete', () => {
    expect(pruneOptionsFromEnv({ SET_PRUNE_MODE: 'yes please' }).mode).toBe('dry-run');
  });
});
