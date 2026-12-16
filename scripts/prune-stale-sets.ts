import { readFileSync } from 'node:fs';
import { parse as parseCsv } from 'csv-parse/sync';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { WORKOUT_REGION, parseWorkoutRows, workoutSetsTableName } from '../lambda/workout-schema';
import {
  DEFAULT_PRUNE_OPTIONS,
  pruneStaleSets,
  pruneSummary,
  staleSetLines,
  type PruneOptions,
  type SetStore,
  type StoredItem,
} from '../lambda/workout-set-prune';

/**
 * Lists, and with --apply deletes, stored sets that an exported CSV no longer
 * contains — the same check the importer runs after each import
 * (lambda/workout-set-prune.ts), run by hand against a file on disk.
 *
 * Dry run by default; it only reads:
 *
 *   npx ts-node --prefer-ts-exts scripts/prune-stale-sets.ts --stage=prod --csv="Fitness Point.csv"
 *
 * Options:
 *   --days=N | --days=all   dates within N days of the file's latest (default 60)
 *   --limit=N               refuse to delete more than N (default 50)
 *   --date=YYYY-MM-DD       print this date's stale sets first, apart from the rest
 *   --apply                 delete them (still refused over the limit)
 */

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

async function main(): Promise<void> {
  const stage = arg('stage');
  const csvPath = arg('csv');
  if (!stage || !csvPath) {
    throw new Error('Usage: --stage=<dev|prod> --csv=<path> [--days=N|all] [--limit=N] [--date=YYYY-MM-DD] [--apply]');
  }
  const days = arg('days');
  const limit = arg('limit');
  const options: PruneOptions = {
    mode: process.argv.includes('--apply') ? 'apply' : 'dry-run',
    lookbackDays: days === 'all' ? null : days ? Number(days) : DEFAULT_PRUNE_OPTIONS.lookbackDays,
    maxDeletes: limit ? Number(limit) : DEFAULT_PRUNE_OPTIONS.maxDeletes,
  };

  const records = parseCsv(readFileSync(csvPath, 'utf-8'), {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
    bom: true,
  }) as Record<string, string>[];
  const { sets, skipped, skippedDates } = parseWorkoutRows(records);
  console.log(`${csvPath}: ${sets.length} sets, ${skipped} skipped row(s)`);

  const table = workoutSetsTableName(stage);
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: WORKOUT_REGION }));
  const store: SetStore = {
    async queryDate(date) {
      const items: StoredItem[] = [];
      let lastKey: Record<string, unknown> | undefined;
      do {
        const page = await ddb.send(
          new QueryCommand({
            TableName: table,
            KeyConditionExpression: '#d = :date',
            ExpressionAttributeNames: { '#d': 'date' },
            ExpressionAttributeValues: { ':date': date },
            ExclusiveStartKey: lastKey,
          }),
        );
        items.push(...((page.Items ?? []) as StoredItem[]));
        lastKey = page.LastEvaluatedKey;
      } while (lastKey);
      return items;
    },
    async deleteSets(keys) {
      for (let i = 0; i < keys.length; i += 25) {
        let requests = keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
        for (let attempt = 0; requests.length > 0; attempt += 1) {
          if (attempt === 5) throw new Error(`${requests.length} delete(s) left unprocessed`);
          const result = await ddb.send(new BatchWriteCommand({ RequestItems: { [table]: requests } }));
          requests = (result.UnprocessedItems?.[table] ?? []) as typeof requests;
          if (requests.length) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        }
      }
    },
  };

  const result = await pruneStaleSets(store, sets, options, skippedDates);
  console.log(`\n${table}: ${pruneSummary(result)}`);
  if (result.protectedDates.length) {
    console.log(`Not checked (a row failed to parse): ${result.protectedDates.join(', ')}`);
  }

  const focus = arg('date');
  const focused = focus ? result.stale.filter((s) => s.date === focus) : [];
  const others = focus ? result.stale.filter((s) => s.date !== focus) : result.stale;
  if (focus) {
    console.log(`\n${focus}: ${focused.length} stale set(s)`);
    console.log(staleSetLines(focused, Infinity).join('\n'));
  }
  console.log(`\n${focus ? 'Other dates' : 'All dates'}: ${others.length} stale set(s)`);
  if (others.length) console.log(staleSetLines(others, Infinity).join('\n'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
