const { parseArgs, backfill, DEFAULT_TIMESTAMP } = require('../scripts/backfill-user-creation-time');
const { ScanCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');

describe('scripts/backfill-user-creation-time.js', () => {
    it('defaults to 2026-09-19T12:00:00.000Z and parses flags', () => {
        expect(parseArgs([]).timestamp).toBe(DEFAULT_TIMESTAMP);
        const args = parseArgs(['--dry-run', '--timestamp', '2026-09-19T17:00:00.000Z', '--table', 'T']);
        expect(args.dryRun).toBe(true);
        expect(args.timestamp).toBe('2026-09-19T17:00:00.000Z');
        expect(args.tableName).toBe('T');
    });

    it('dry-run makes no writes', async () => {
        const send = jest.fn().mockResolvedValue({
            Items: [{ googleUserId: 'a' }, { googleUserId: 'b', userCreationTime: '2026-01-01T00:00:00.000Z' }],
        });
        const result = await backfill({ send }, { tableName: 'T', timestamp: DEFAULT_TIMESTAMP, dryRun: true });
        expect(result).toMatchObject({ total: 2, missing: 1, updated: 0 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0]).toBeInstanceOf(ScanCommand);
    });

    it('updates only users missing userCreationTime, conditionally', async () => {
        const send = jest.fn()
            .mockResolvedValueOnce({
                Items: [{ googleUserId: 'a' }, { googleUserId: 'b', userCreationTime: '2026-01-01T00:00:00.000Z' }],
            })
            .mockResolvedValueOnce({});
        const result = await backfill({ send }, { tableName: 'T', timestamp: DEFAULT_TIMESTAMP, dryRun: false });
        expect(result).toMatchObject({ total: 2, missing: 1, updated: 1, skipped: 0 });
        const update = send.mock.calls[1][0];
        expect(update).toBeInstanceOf(UpdateCommand);
        expect(update.input.Key).toEqual({ googleUserId: 'a' });
        expect(update.input.ConditionExpression).toBe('attribute_not_exists(userCreationTime)');
        expect(update.input.ExpressionAttributeValues).toEqual({ ':ts': DEFAULT_TIMESTAMP });
    });

    it('treats ConditionalCheckFailedException as a safe skip', async () => {
        const err = new Error('condition failed');
        err.name = 'ConditionalCheckFailedException';
        const send = jest.fn()
            .mockResolvedValueOnce({ Items: [{ googleUserId: 'a' }] })
            .mockRejectedValueOnce(err);
        const result = await backfill({ send }, { tableName: 'T', timestamp: DEFAULT_TIMESTAMP, dryRun: false });
        expect(result).toMatchObject({ updated: 0, skipped: 1 });
    });
});
