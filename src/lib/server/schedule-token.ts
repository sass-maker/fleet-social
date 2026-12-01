import { eq } from 'drizzle-orm';
import { bytesToHex, randomHex, timingSafeEqual, utf8Bytes } from '$lib/domain/bytes';
import { first, type AppDb } from './db/client';
import { appSettings } from './db/schema';

export const SCHEDULE_TOKEN_PREFIX = 'sched_';
const RAW_HEX_LEN = 64;
const DISPLAY_PREFIX_LEN = SCHEDULE_TOKEN_PREFIX.length + 6;
const SETTING_KEY = 'schedule_token';

interface StoredScheduleToken {
	hash: string;
	prefix: string;
	createdAt: string;
}

export function isScheduleTokenFormat(raw: string | null | undefined): raw is string {
	if (!raw?.startsWith(SCHEDULE_TOKEN_PREFIX)) return false;
	const hex = raw.slice(SCHEDULE_TOKEN_PREFIX.length);
	return hex.length === RAW_HEX_LEN && /^[0-9a-fA-F]+$/.test(hex);
}

export async function hashScheduleToken(raw: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		'SHA-256',
		utf8Bytes(`schedule:${raw}`) as BufferSource
	);
	return bytesToHex(new Uint8Array(digest));
}

function parseStoredScheduleToken(value: string | undefined): StoredScheduleToken | null {
	if (!value) return null;
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			typeof (parsed as StoredScheduleToken).hash !== 'string' ||
			!/^[0-9a-f]{64}$/.test((parsed as StoredScheduleToken).hash) ||
			typeof (parsed as StoredScheduleToken).prefix !== 'string' ||
			!/^sched_[0-9a-f]{6}$/.test((parsed as StoredScheduleToken).prefix) ||
			typeof (parsed as StoredScheduleToken).createdAt !== 'string' ||
			Number.isNaN(Date.parse((parsed as StoredScheduleToken).createdAt))
		) {
			return null;
		}
		return parsed as StoredScheduleToken;
	} catch {
		return null;
	}
}

interface ScheduleTokenStatus {
	configured: boolean;
	prefix: string | null;
	createdAt: Date | null;
}

async function readStoredScheduleToken(db: AppDb): Promise<StoredScheduleToken | null> {
	const row = await first(db.select().from(appSettings).where(eq(appSettings.key, SETTING_KEY)));
	return parseStoredScheduleToken(row?.value);
}

export async function readScheduleToken(db: AppDb): Promise<ScheduleTokenStatus> {
	const stored = await readStoredScheduleToken(db);
	if (!stored) return { configured: false, prefix: null, createdAt: null };
	return {
		configured: true,
		prefix: stored.prefix,
		createdAt: new Date(stored.createdAt)
	};
}

export async function rotateScheduleToken(
	db: AppDb
): Promise<{ token: string; prefix: string; createdAt: Date }> {
	const token = `${SCHEDULE_TOKEN_PREFIX}${randomHex(32)}`;
	const prefix = token.slice(0, DISPLAY_PREFIX_LEN);
	const createdAt = new Date();
	const value = JSON.stringify({
		hash: await hashScheduleToken(token),
		prefix,
		createdAt: createdAt.toISOString()
	});
	await db
		.insert(appSettings)
		.values({ key: SETTING_KEY, value, updatedAt: createdAt })
		.onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: createdAt } });
	return { token, prefix, createdAt };
}

export async function revokeScheduleToken(db: AppDb): Promise<boolean> {
	const rows = await db
		.delete(appSettings)
		.where(eq(appSettings.key, SETTING_KEY))
		.returning({ key: appSettings.key });
	return rows.length > 0;
}

export async function verifyScheduleToken(
	db: AppDb,
	raw: string | null | undefined
): Promise<boolean> {
	if (!isScheduleTokenFormat(raw)) return false;
	const stored = await readStoredScheduleToken(db);
	if (!stored) return false;
	const candidate = await hashScheduleToken(raw);
	return timingSafeEqual(utf8Bytes(stored.hash), utf8Bytes(candidate));
}
