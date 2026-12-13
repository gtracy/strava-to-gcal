#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

// Default backfill timestamp for existing users: 12:00pm on 9/19/2026 (UTC).
// Override with --timestamp, e.g. 2026-09-19T17:00:00.000Z for 12:00pm CDT.
const DEFAULT_TIMESTAMP = '2026-09-19T12:00:00.000Z';

const envPath = path.join(__dirname, '..', 'env.json');
if (fs.existsSync(envPath)) {
    try {
        const envConfig = JSON.parse(fs.readFileSync(envPath, 'utf8'));
        const variables = envConfig.StravaSyncFunction || Object.values(envConfig)[0];
        if (variables && typeof variables === 'object') {
            Object.assign(process.env, variables);
        }
    } catch (e) {
        logger.warn({ errMessage: e.message }, 'Failed to parse env.json, falling back to environment variables');
    }
}

function parseArgs(argv = process.argv.slice(2)) {
    const getArg = (flag, defaultValue) => {
        const idx = argv.indexOf(flag);
        return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : defaultValue;
    };
    return {
        showHelp: argv.includes('--help') || argv.includes('-h'),
        dryRun: argv.includes('--dry-run'),
        region: getArg('--region', process.env.AWS_REGION || 'us-east-2'),
        profile: getArg('--profile', process.env.AWS_PROFILE || 'strava-gcal'),
        tableName: getArg('--table', process.env.USERS_TABLE_NAME || 'StravaGcal-Users'),
        timestamp: getArg('--timestamp', DEFAULT_TIMESTAMP),
    };
}

function printHelp() {
    console.log(`
Usage: node scripts/backfill-user-creation-time.js [options]

Sets userCreationTime on StravaGcal-Users records that don't have one yet.
Idempotent: records that already have userCreationTime are never overwritten.

Options:
  --dry-run             List affected users without writing
  --timestamp <iso>     Timestamp to set (default: ${DEFAULT_TIMESTAMP})
  --table <tableName>   DynamoDB table name (default: USERS_TABLE_NAME or 'StravaGcal-Users')
  --profile <profile>   AWS CLI profile to use (default: env.AWS_PROFILE or 'strava-gcal')
  --region <region>     AWS Region (default: env.AWS_REGION or 'us-east-2')
  --help, -h            Show this help message
`);
}

async function scanAllUsers(docClient, tableName) {
    const items = [];
    let lastEvaluatedKey;
    do {
        const params = { TableName: tableName };
        if (lastEvaluatedKey) params.ExclusiveStartKey = lastEvaluatedKey;
        const response = await docClient.send(new ScanCommand(params));
        if (response.Items) items.push(...response.Items);
        lastEvaluatedKey = response.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return items;
}

async function backfill(docClient, { tableName, timestamp, dryRun }) {
    const users = await scanAllUsers(docClient, tableName);
    const missing = users.filter(u => !u.userCreationTime);
    const result = { total: users.length, missing: missing.length, updated: 0, skipped: 0, dryRun };
    if (dryRun) return { ...result, users: missing };
    for (const user of missing) {
        try {
            await docClient.send(new UpdateCommand({
                TableName: tableName,
                Key: { googleUserId: user.googleUserId },
                UpdateExpression: 'SET userCreationTime = :ts',
                ConditionExpression: 'attribute_not_exists(userCreationTime)',
                ExpressionAttributeValues: { ':ts': timestamp },
            }));
            result.updated += 1;
        } catch (err) {
            if (err.name === 'ConditionalCheckFailedException') {
                result.skipped += 1;
            } else {
                throw err;
            }
        }
    }
    return result;
}

async function main() {
    const options = parseArgs();
    if (options.showHelp) {
        printHelp();
        return;
    }
    if (Number.isNaN(Date.parse(options.timestamp))) {
        console.error(`Invalid --timestamp: ${options.timestamp}`);
        process.exit(1);
    }
    if (!process.env.AWS_PROFILE && options.profile) {
        process.env.AWS_PROFILE = options.profile;
    }
    const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: options.region }));
    try {
        const result = await backfill(docClient, options);
        if (options.dryRun) {
            console.log(`Dry run: ${result.missing} of ${result.total} users in ${options.tableName} lack userCreationTime and would be set to ${options.timestamp}:`);
            result.users.forEach(u => console.log(`  ${u.googleUserId} ${u.email || ''}`));
        } else {
            console.log(`Backfill complete: ${result.updated} updated, ${result.skipped} skipped (already set), ${result.total} total users in ${options.tableName}.`);
        }
    } catch (err) {
        console.error(`Backfill failed: ${err.message}`);
        process.exit(1);
    }
}

if (require.main === module) {
    main();
} else {
    module.exports = { parseArgs, scanAllUsers, backfill, DEFAULT_TIMESTAMP };
}
