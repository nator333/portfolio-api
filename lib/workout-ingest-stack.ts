import * as cdk from 'aws-cdk-lib/core';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sesActions from 'aws-cdk-lib/aws-ses-actions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import { S3EventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as path from 'path';
import { SETS_BY_EXERCISE_INDEX, workoutSetsTableName, workoutSummaryTableName } from '../lambda/workout-schema';
import { workoutPlanTableName } from '../lambda/workout-plan-schema';
import { CHAT_MODEL_ID, HEALTH_TIME_ZONE } from './portfolio-api-stack';

/**
 * Model for the import email's one-line coach note. Haiku, as for the site
 * chat: it is a sentence or two per import, so the cost barely registers
 * against the Bedrock budget.
 */
const COACH_MODEL_ID = CHAT_MODEL_ID;

/** Prefix SES writes inbound mail under, so the bucket stays tidy and the event filter is scoped. */
const INBOX_PREFIX = 'inbox/';

export interface WorkoutIngestStackProps extends cdk.StackProps {
  /** Deployment stage, e.g. "dev" or "prod". */
  readonly stage: string;
  /**
   * Name of the *existing, active* SES receipt-rule-set this stack appends its
   * workout rule to. The site domain's inbound mail is owned by
   * kotlin-ses-forward, whose rule set is named after that service. Passed as
   * context so the value (which that public repo deliberately masks) is not
   * committed here.
   */
  readonly ruleSetName: string;
  /** The owner's address: the only accepted sender, and where reports are sent. */
  readonly adminEmail: string;
  /**
   * Address the CSV is emailed to, e.g. workout@example.com. Built from
   * deploy-time context rather than committed, so the domain stays out of this
   * public repo. Also the verified SES sender for the report email.
   */
  readonly recipient: string;
}

/**
 * us-west-2 stack for the workout CSV pipeline. It must live in us-west-2 because
 * SES email-receiving for the site domain (and thus the S3 drop) is only active
 * there; the public read API stays in us-west-1 and reads the summary table
 * cross-region. See lib/portfolio-api-stack.ts and bin/portfolio-api.ts.
 */
export class WorkoutIngestStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: WorkoutIngestStackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('stage', props.stage);

    // Retaining named resources is right for prod, but it turns any failed
    // *first* deploy into a dead end: the tables survive the rollback, and the
    // retry then fails with "already exists" because their names are fixed. The
    // workout data is fully reconstructible by re-sending the CSV (every import
    // recomputes from scratch), so outside prod these are disposable.
    const isProd = props.stage === 'prod';
    const removalPolicy = isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

    // Raw inbound MIME messages. Parsed data lives in DynamoDB, so the raw mail
    // is transient — expire it after 90 days to cap storage.
    const mailBucket = new s3.Bucket(this, 'WorkoutMailBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [{ prefix: INBOX_PREFIX, expiration: cdk.Duration.days(90) }],
      removalPolicy,
      // A retained bucket cannot be emptied by CloudFormation; only ask for
      // auto-delete where the bucket is destroyed anyway.
      autoDeleteObjects: !isProd,
    });

    // Explicit, deterministic names so the us-west-1 query Lambda can reference
    // the summary table by literal name/ARN without a cross-region CFN reference.
    const setsTable = new dynamodb.Table(this, 'WorkoutSetsTable', {
      tableName: workoutSetsTableName(props.stage),
      partitionKey: { name: 'date', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy,
    });

    // Every set of one exercise, in date order — see SETS_BY_EXERCISE_INDEX.
    // Both key attributes already exist on each item, so this costs nothing at
    // write time beyond the index's own write units and needs no re-import to
    // populate: DynamoDB backfills it from the table.
    //
    // Projected in full because the reader wants the whole set (weight, reps,
    // volume, muscle, note) — an INCLUDE list would name every non-key
    // attribute anyway, and the history is a few megabytes.
    setsTable.addGlobalSecondaryIndex({
      indexName: SETS_BY_EXERCISE_INDEX,
      partitionKey: { name: 'exercise', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'date', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    const summaryTable = new dynamodb.Table(this, 'WorkoutSummaryTable', {
      tableName: workoutSummaryTableName(props.stage),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy,
    });

    // The authored program those sets are meant to fulfil: one immutable item per
    // version, partitioned by plan (see lambda/workout-plan-schema.ts). It sits
    // with the other workout tables rather than in the us-west-1 API stack so the
    // whole training dataset lives in one region and one stack, and so a reader
    // over there reaches it by the same literal name/ARN path already used for
    // the summary table.
    //
    // Nothing in this stack writes it — the ingest pipeline only ever appends
    // history, while a program is hand-authored — so it is seeded and revised out
    // of band by scripts/publish-workout-plan.ts. The ingest Lambda does read it,
    // to judge its import report against the current weekly set targets.
    const planTable = new dynamodb.Table(this, 'WorkoutPlanTable', {
      tableName: workoutPlanTableName(props.stage),
      partitionKey: { name: 'planId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      // Destroyable outside prod for the same reason as the tables above, and
      // safe to destroy for a related one: version 1 is committed in source, so a
      // dev table can be rebuilt by re-running the publish script.
      removalPolicy,
    });

    const ingestFn = new lambdaNode.NodejsFunction(this, 'WorkoutIngestFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'workout-ingest.ts'),
      runtime: lambda.Runtime.NODEJS_20_X,
      // The full-history import parses a ~16k-row CSV and does hundreds of
      // BatchWrites, so give it more headroom than the request/response Lambdas.
      timeout: cdk.Duration.minutes(5),
      memorySize: 512,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        WORKOUT_SETS_TABLE_NAME: setsTable.tableName,
        WORKOUT_SUMMARY_TABLE_NAME: summaryTable.tableName,
        // Read-only: the import report judges recent volume against the current
        // weekly set targets.
        WORKOUT_PLAN_TABLE_NAME: planTable.tableName,
        ADMIN_EMAIL: props.adminEmail,
        MAIL_FROM: props.recipient,
        // The coach note at the top of the report. This stack already runs in
        // us-west-2, where the inference profile lives.
        BEDROCK_REGION: this.region,
        COACH_MODEL_ID,
        // The owner's zone, so "today" for recovery and the streak is the
        // owner's day, as it is for the training-recommendation tool.
        HEALTH_TIME_ZONE,
        // After writing the sets, delete stored sets the file no longer has, on
        // the file's dates within the lookback window (see
        // lambda/workout-set-prune.ts). "dry-run" only reports them in the
        // import email; "off" skips the check. "all" checks every date in the file.
        SET_PRUNE_MODE: 'apply',
        SET_PRUNE_LOOKBACK_DAYS: '60',
        SET_PRUNE_MAX_DELETES: '50',
      },
    });

    setsTable.grantReadWriteData(ingestFn);
    summaryTable.grantReadWriteData(ingestFn);
    planTable.grantReadData(ingestFn);
    mailBucket.grantRead(ingestFn);
    ingestFn.addEventSource(
      new S3EventSource(mailBucket, {
        events: [s3.EventType.OBJECT_CREATED],
        filters: [{ prefix: INBOX_PREFIX }],
      }),
    );

    // SendEmail (SESv2) for the import report. The domain identity is verified in
    // this region by kotlin-ses-forward, so no identity is created here.
    ingestFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ses:SendEmail'],
        resources: ['*'],
      }),
    );

    // Same grant as the chat Lambdas: the "us." inference profile in this
    // region, plus the foundation models in every region it can route to.
    ingestFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/us.anthropic.*`,
          'arn:aws:bedrock:*::foundation-model/anthropic.*',
        ],
      }),
    );

    // Append the workout receipt rule to the rule set owned by kotlin-ses-forward.
    // A receipt rule is an independent resource, so this stack can add its own
    // rule to that shared, externally-managed rule set without conflict — as long
    // as the rule set is already active.
    const ruleSet = ses.ReceiptRuleSet.fromReceiptRuleSetName(
      this,
      'ExistingRuleSet',
      props.ruleSetName,
    );
    new ses.ReceiptRule(this, 'WorkoutReceiptRule', {
      ruleSet,
      receiptRuleName: `workout-import-${props.stage}`,
      recipients: [props.recipient],
      enabled: true,
      scanEnabled: true,
      actions: [new sesActions.S3({ bucket: mailBucket, objectKeyPrefix: INBOX_PREFIX })],
    });

    new cdk.CfnOutput(this, 'MailBucketName', { value: mailBucket.bucketName });
    new cdk.CfnOutput(this, 'WorkoutSummaryTableName', { value: summaryTable.tableName });
    new cdk.CfnOutput(this, 'WorkoutPlanTableName', { value: planTable.tableName });
  }
}
