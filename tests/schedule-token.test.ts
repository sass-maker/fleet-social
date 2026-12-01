import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { hashApiKey } from '$lib/server/api-keys';
import type { AppDb } from '$lib/server/db/client';
import { appSettings } from '$lib/server/db/schema';
import { createTestDb } from '$lib/server/db/test';
import {
	SCHEDULE_TOKEN_PREFIX,
	hashScheduleToken,
	isScheduleTokenFormat,
	readScheduleToken,
	revokeScheduleToken,
	rotateScheduleToken,
	verifyScheduleToken
} from '$lib/server/schedule-token';

describe('approved scheduling token', () => {
	let db: AppDb;
	let close: () => void;

	beforeAll(async () => {
		({ db, close } = await createTestDb());
	});
	afterAll(() => close());

	it('is absent until generated and stores only a domain-separated hash', async () => {
		expect(await readScheduleToken(db)).toEqual({
			configured: false,
			prefix: null,
			createdAt: null
		});
		const { token, prefix, createdAt } = await rotateScheduleToken(db);
		expect(isScheduleTokenFormat(token)).toBe(true);
		expect(token.startsWith(SCHEDULE_TOKEN_PREFIX)).toBe(true);
		expect(token.startsWith(prefix)).toBe(true);
		expect(createdAt).toBeInstanceOf(Date);
		expect(await verifyScheduleToken(db, token)).toBe(true);
		const rows = await db.select().from(appSettings).where(eq(appSettings.key, 'schedule_token'));
		expect(rows).toHaveLength(1);
		expect(rows[0].value).not.toContain(token);
		expect(Object.keys(JSON.parse(rows[0].value)).sort()).toEqual(['createdAt', 'hash', 'prefix']);
		expect(await hashScheduleToken(token)).not.toBe(await hashApiKey(token));
	});

	it('rejects malformed, stale and revoked values', async () => {
		const first = await rotateScheduleToken(db);
		const current = await rotateScheduleToken(db);
		expect(await verifyScheduleToken(db, current.token)).toBe(true);
		expect(await verifyScheduleToken(db, first.token)).toBe(false);
		expect(await verifyScheduleToken(db, null)).toBe(false);
		expect(await verifyScheduleToken(db, 'sched_' + 'a'.repeat(63))).toBe(false);
		expect(await verifyScheduleToken(db, 'cog_' + 'a'.repeat(64))).toBe(false);
		expect(await revokeScheduleToken(db)).toBe(true);
		expect(await verifyScheduleToken(db, current.token)).toBe(false);
		expect(await revokeScheduleToken(db)).toBe(false);
	});

	it('does not return a token when the atomic settings write fails', async () => {
		const failingDb = {
			insert: () => ({
				values: () => ({
					onConflictDoUpdate: async () => {
						throw new Error('database unavailable');
					}
				})
			})
		} as unknown as AppDb;
		await expect(rotateScheduleToken(failingDb)).rejects.toThrow('database unavailable');
	});

	it('keeps concurrent rotations to one complete active record', async () => {
		const tokens = await Promise.all([rotateScheduleToken(db), rotateScheduleToken(db)]);
		const accepted = await Promise.all(tokens.map(({ token }) => verifyScheduleToken(db, token)));
		expect(accepted.filter(Boolean)).toHaveLength(1);
		const active = await readScheduleToken(db);
		expect(active.configured).toBe(true);
		expect(tokens.some(({ prefix }) => prefix === active.prefix)).toBe(true);
	});
});
