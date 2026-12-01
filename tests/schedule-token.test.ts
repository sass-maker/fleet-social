import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashApiKey } from '$lib/server/api-keys';
import type { AppDb } from '$lib/server/db/client';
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
		const rows = await db.select().from((await import('$lib/server/db/schema')).appSettings);
		expect(rows.map((row) => row.value).join('|')).not.toContain(token);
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
});
