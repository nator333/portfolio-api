import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handler as getReadiness } from './get-readiness';
import { toolErrorFromResponse } from './tool-error';
import { handler as getMuscleVolumeStatus } from './get-muscle-volume-status';
import { handler as getWorkoutPlan } from './get-workout-plan';
import { handler as getWorkoutSets } from './get-workout-sets';
import type { MuscleVolumeRow } from './muscle-volume-status';
import type { PlanSession } from './workout-plan-schema';
import { addDays, isValidTimeZone, localDate } from './readiness';
import {
  ROTATION_LOOKBACK_DAYS,
  recommendTraining,
  type ReadinessSummary,
  type TrainingDay,
} from './training-recommendation';
import { corsHeaders } from './cors';

/**
 * Today's session and how hard to run it: readiness joined with the volume
 * status, the plan and the recent log (see training-recommendation.ts for the
 * join itself).
 *
 * The inputs are read by calling their own handlers in-process, exactly
 * as the MCP server does, rather than by repeating their queries here. Each
 * already owns a judgement — what "today" is for readiness, what the trailing
 * window and the current targets are for the volume status, how the menu and
 * targets compose for the plan — and a second copy of any of those is how the
 * progress page and the plan came to disagree about chest. Reusing the
 * handlers means this answer and the individual tools cannot drift apart.
 *
 * Failure is asymmetric on purpose. The plan, the volume status and the logged
 * sets are this API's own data: if either fails, there is nothing sound to recommend and the
 * error is passed through. Readiness depends on the owner's watch and a Google
 * grant; if it fails, the session choice (which needs neither) is still
 * returned, with intensity withheld and the reason stated.
 *
 * Reached only through the MCP server's admin gate: there is no REST route.
 */

/**
 * The owner's zone, for "today" in days-since-trained. The MCP function is
 * configured with it as HEALTH_TIME_ZONE; the fallback is the same zone.
 */
const OWNER_TIME_ZONE = 'America/Toronto';

const ownerTimeZone = (): string => {
  const configured = process.env.HEALTH_TIME_ZONE;
  return configured && isValidTimeZone(configured) ? configured : OWNER_TIME_ZONE;
};

const proxyEvent = (query: Record<string, string | undefined>): APIGatewayProxyEvent =>
  ({ body: null, queryStringParameters: query, pathParameters: null, headers: {} }) as unknown as APIGatewayProxyEvent;

const ok = (r: APIGatewayProxyResult) => r.statusCode >= 200 && r.statusCode < 300;

export const handler = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  const headers = { 'Content-Type': 'application/json', ...corsHeaders(event) };
  const planId = event.queryStringParameters?.planId?.trim() || undefined;

  const asOf = new Date();
  const today = localDate(asOf, ownerTimeZone());
  const [plan, volume, sets, readiness] = await Promise.all([
    getWorkoutPlan(proxyEvent({ planId })),
    getMuscleVolumeStatus(proxyEvent({ planId })),
    // The rotation's lookback, which covers recovery's: one read for both.
    getWorkoutSets(proxyEvent({ from: addDays(today, -ROTATION_LOOKBACK_DAYS), to: today })),
    // A readiness failure must not take the session choice down with it.
    getReadiness(proxyEvent({})).catch(
      (error: unknown): APIGatewayProxyResult => {
        console.error('Readiness read failed', error);
        return { statusCode: 500, body: JSON.stringify({ message: 'Readiness could not be read' }) };
      },
    ),
  ]);

  for (const [name, result] of [['plan', plan], ['volume status', volume], ['logged sets', sets]] as const) {
    if (!ok(result)) {
      const detail = JSON.parse(result.body || '{}') as { message?: string };
      return {
        statusCode: result.statusCode,
        headers,
        body: JSON.stringify({ message: `Could not read the ${name}: ${detail.message ?? result.statusCode}` }),
      };
    }
  }

  const planBody = JSON.parse(plan.body) as {
    planId: string;
    version: number;
    rotation: string[];
    bonusSessions: string[];
    sessions: PlanSession[];
  };
  const volumeBody = JSON.parse(volume.body) as { window: unknown; muscles: MuscleVolumeRow[] };
  const setsBody = JSON.parse(sets.body) as { days: { date: string; sets: { muscle: string; exercise: string }[] }[] };
  const trainingDays: TrainingDay[] = setsBody.days.map((day) => ({
    date: day.date,
    muscles: [...new Set(day.sets.map((set) => set.muscle))],
    exercises: [...new Set(day.sets.map((set) => set.exercise).filter(Boolean))],
  }));
  const readinessBody = JSON.parse(readiness.body || '{}') as {
    status?: ReadinessSummary['status'];
    date?: string;
    verdict?: ReadinessSummary['verdict'];
    reasons?: string[];
    message?: string;
  };

  const readinessSummary: ReadinessSummary = ok(readiness)
    ? {
        status: readinessBody.status ?? 'unavailable',
        date: readinessBody.date ?? null,
        verdict: readinessBody.verdict ?? null,
        reasons: readinessBody.reasons ?? [],
      }
    : (() => {
        const error = toolErrorFromResponse(readiness.statusCode, readiness.body);
        return { status: 'unavailable' as const, date: null, verdict: null, reasons: [error.message], error };
      })();

  const recommendation = recommendTraining({
    readiness: readinessSummary,
    volume: volumeBody.muscles,
    rotation: planBody.rotation,
    bonusSessions: planBody.bonusSessions,
    sessions: planBody.sessions,
    today,
    trainingDays,
  });

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      asOf: asOf.toISOString(),
      plan: { planId: planBody.planId, version: planBody.version },
      volumeWindow: volumeBody.window,
      ...recommendation,
    }),
  };
};
