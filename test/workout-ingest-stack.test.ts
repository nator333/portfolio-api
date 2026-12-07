import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { WorkoutIngestStack } from '../lib/workout-ingest-stack';

function synthStack(stage = 'test') {
  const app = new cdk.App();
  const stack = new WorkoutIngestStack(app, 'WorkoutTestStack', {
    env: { account: '123456789012', region: 'us-west-2' },
    stage,
    ruleSetName: 'ksf-rule-set-test',
    adminEmail: 'admin@example.com',
    recipient: 'workout@example.com',
  });
  return Template.fromStack(stack);
}

test('indexes the sets table by exercise so one lift is a single query', () => {
  const template = synthStack();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'portfolio-workout-sets-test',
    GlobalSecondaryIndexes: [
      {
        IndexName: 'exercise-date-index',
        KeySchema: [
          { AttributeName: 'exercise', KeyType: 'HASH' },
          { AttributeName: 'date', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
  });
});

test('creates the raw-sets and summary tables with deterministic names', () => {
  const template = synthStack();

  template.resourceCountIs('AWS::DynamoDB::Table', 3);
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'portfolio-workout-sets-test',
    KeySchema: [
      { AttributeName: 'date', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  });
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'portfolio-workout-summary-test',
    KeySchema: [
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ],
  });
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'portfolio-workout-plan-test',
    KeySchema: [
      { AttributeName: 'planId', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  });
});

test('retains tables in prod but destroys them elsewhere', () => {
  // Non-prod must be destroyable: retained tables have fixed names, so a failed
  // first deploy would otherwise orphan them and block every later retry with
  // "already exists".
  const dev = synthStack('dev');
  for (const table of Object.values(dev.findResources('AWS::DynamoDB::Table'))) {
    expect(table.DeletionPolicy).toBe('Delete');
  }

  const prod = synthStack('prod');
  for (const table of Object.values(prod.findResources('AWS::DynamoDB::Table'))) {
    expect(table.DeletionPolicy).toBe('Retain');
  }
  prod.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
});

test('creates an S3 mail bucket that SES may write to', () => {
  const template = synthStack();

  template.resourceCountIs('AWS::S3::Bucket', 1);
  template.hasResourceProperties('AWS::S3::BucketPolicy', {
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({
          Principal: { Service: 'ses.amazonaws.com' },
          Action: 's3:PutObject',
        }),
      ]),
    },
  });
});

test('appends a receipt rule matching the configured address to the existing rule set', () => {
  const template = synthStack();

  template.hasResourceProperties('AWS::SES::ReceiptRule', {
    RuleSetName: 'ksf-rule-set-test',
    Rule: Match.objectLike({
      Recipients: ['workout@example.com'],
      Enabled: true,
      ScanEnabled: true,
      Actions: [Match.objectLike({ S3Action: Match.objectLike({ ObjectKeyPrefix: 'inbox/' }) })],
    }),
  });
});

test('ingest Lambda may send email and is triggered by S3 object creation', () => {
  const template = synthStack();

  // S3 -> Lambda notification wiring is created via the custom resource.
  template.resourceCountIs('Custom::S3BucketNotifications', 1);

  const policies = template.findResources('AWS::IAM::Policy');
  const sesPolicies = Object.values(policies).filter((p) =>
    p.Properties.PolicyDocument.Statement.some(
      (s: { Action?: string | string[] }) =>
        (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('ses:SendEmail'),
    ),
  );
  expect(sesPolicies.length).toBe(1);
});

test('ingest Lambda may read the plan table, for the report\'s weekly targets', () => {
  const template = synthStack();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Environment: {
      Variables: Match.objectLike({ WORKOUT_PLAN_TABLE_NAME: Match.anyValue() }),
    },
  });

  const policies = Object.values(template.findResources('AWS::IAM::Policy'));
  const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
  const writesPlan = statements.some(
    (s: { Action?: string | string[]; Resource?: unknown }) =>
      JSON.stringify(s.Resource ?? '').includes('WorkoutPlanTable') &&
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some((a) => a === 'dynamodb:PutItem'),
  );
  const readsPlan = statements.some(
    (s: { Action?: string | string[]; Resource?: unknown }) =>
      JSON.stringify(s.Resource ?? '').includes('WorkoutPlanTable') &&
      (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('dynamodb:Query'),
  );
  expect(readsPlan).toBe(true);
  expect(writesPlan).toBe(false);
});

test('ingest Lambda may invoke Bedrock for the report\'s coach note', () => {
  const template = synthStack();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Environment: {
      Variables: Match.objectLike({
        BEDROCK_REGION: 'us-west-2',
        COACH_MODEL_ID: Match.stringLikeRegexp('^us\\.anthropic\\.'),
      }),
    },
  });

  const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
    (p) => p.Properties.PolicyDocument.Statement,
  );
  const invoke = statements.find((s: { Action?: string | string[] }) =>
    (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('bedrock:InvokeModel'),
  );
  expect(invoke).toBeDefined();
  // Anthropic models only, never a blanket grant.
  expect(JSON.stringify(invoke.Resource)).not.toContain('"*"');
  expect(JSON.stringify(invoke.Resource)).toContain('anthropic');
});

test('ingest Lambda knows the owner\'s time zone, for "today" in recovery', () => {
  synthStack()
    .hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ HEALTH_TIME_ZONE: 'America/Toronto' }) },
    });
});
