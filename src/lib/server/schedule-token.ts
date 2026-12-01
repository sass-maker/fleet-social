import { bytesToHex, randomHex, timingSafeEqual, utf8Bytes } from '$lib/domain/bytes';
import { readAppSetting, writeAppSetting } from './app-settings';
import type { AppDb } from './db/client';

export const SCHEDULE_TOKEN_PREFIX = 'sched_';
const RAW_HEX_LEN = 64;
const DISPLAY_PREFIX_LEN = SCHEDULE_TOKEN_PREFIX.length + 6;

const HASH_KEY = 'schedule_token_hash';
const PREFIX_KEY = 'schedule_token_prefix';
const CREATED_KEY = 'schedule_token_created_at';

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

interface ScheduleTokenStatus {
	configured: boolean;
	prefix: string | null;
	createdAt: Date | null;
}

export async function readScheduleToken(db: AppDb): Promise<ScheduleTokenStatus> {
	const [hash, prefix, created] = await Promise.all([
		readAppSetting(db, HASH_KEY, { fresh: true }),
		readAppSetting(db, PREFIX_KEY, { fresh: true }),
		readAppSetting(db, CREATED_KEY, { fresh: true })
	]);
	if (!hash) return { configured: false, prefix: null, createdAt: null };
	const parsed = created ? new Date(created) : null;
	return {
		configured: true,
		prefix: prefix ?? `${SCHEDULE_TOKEN_PREFIX}…`,
		createdAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null
	};
}

export async function rotateScheduleToken(
	db: AppDb
): Promise<{ token: string; prefix: string; createdAt: Date }> {
	const token = `${SCHEDULE_TOKEN_PREFIX}${randomHex(32)}`;
	const prefix = token.slice(0, DISPLAY_PREFIX_LEN);
	const createdAt = new Date();
	const hash = await hashScheduleToken(token);
	await writeAppSetting(db, HASH_KEY, hash);
	await writeAppSetting(db, PREFIX_KEY, prefix);
	await writeAppSetting(db, CREATED_KEY, createdAt.toISOString());
	return { token, prefix, createdAt };
}

export async function revokeScheduleToken(db: AppDb): Promise<boolean> {
	const existing = await readScheduleToken(db);
	if (!existing.configured) return false;
	await writeAppSetting(db, HASH_KEY, '');
	await writeAppSetting(db, PREFIX_KEY, '');
	await writeAppSetting(db, CREATED_KEY, '');
	return true;
}

export async function verifyScheduleToken(
	db: AppDb,
	raw: string | null | undefined
): Promise<boolean> {
	if (!isScheduleTokenFormat(raw)) return false;
	const stored = await readAppSetting(db, HASH_KEY, { fresh: true });
	if (!stored) return false;
	const candidate = await hashScheduleToken(raw);
	return timingSafeEqual(utf8Bytes(stored), utf8Bytes(candidate));
}
