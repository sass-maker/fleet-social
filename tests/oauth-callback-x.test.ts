import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { decryptJson, encryptJson, encryptSecret } from '$lib/server/crypto';
import { newId, type AppDb } from '$lib/server/db/client';
import { connections, drafts, oauthPending, publishTargets, users } from '$lib/server/db/schema';
import { createTestDb, TEST_ENV } from '$lib/server/db/test';
import { bindOAuthState } from '$lib/server/oauth-state';
import { packXPendingSecret } from '$lib/server/providers/x';
import type { ConnectionCredentials } from '$lib/server/providers/types';
import { GET as xCallback } from '../src/routes/api/connections/x/callback/+server';
import {
	noPotentialDeliveryCondition,
	updateConnectionIfSnapshot
} from '$lib/server/oauth-callback';

async function redirected(call: () => unknown): Promise<{ status: number; location: string }> {
	try {
		await call();
	} catch (e) {
		const err = e as { status?: number; location?: string };
		if (typeof err?.status === 'number')
			return { status: err.status, location: String(err.location ?? '') };
		throw e;
	}
	throw new Error('expected a redirect');
}

describe('x oauth callback', () => {
	let db: AppDb;
	let close: () => void;
	let userId: string;

	beforeAll(async () => {
		({ db, close } = await createTestDb());
		const now = new Date();
		userId = newId();
		await db.insert(users).values({
			id: userId,
			email: 'oauth-x@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
	});
	afterAll(() => {
		vi.unstubAllGlobals();
		close();
	});

	async function seedPending(ownerId = userId) {
		const pendingId = newId();
		await db.insert(oauthPending).values({
			id: pendingId,
			userId: ownerId,
			instanceUrl: 'x',
			clientId: 'x-client-id',
			clientSecretEnc: await encryptSecret(
				packXPendingSecret('x-client-secret', 'VERIFIER-123'),
				TEST_ENV.APP_ENCRYPTION_KEY
			),
			expiresAt: new Date(Date.now() + 10 * 60_000),
			createdAt: new Date()
		});
		return pendingId;
	}

	function xFetch() {
		return vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes('/2/oauth2/token')) {
				const body = String((init?.body as URLSearchParams)?.toString?.() ?? init?.body ?? '');
				expect(body).toContain('code_verifier=VERIFIER-123');
				return Response.json({
					access_token: 'x-at',
					refresh_token: 'x-rt',
					expires_in: 7200,
					scope: 'tweet.read tweet.write users.read offline.access media.write'
				});
			}
			if (url.includes('/2/users/me')) {
				return Response.json({
					data: { id: '99', username: 'xuser', name: 'X User' }
				});
			}
			return new Response('unmocked', { status: 404 });
		});
	}

	it('creates the connection and stores the verifier-derived tokens', async () => {
		const pendingId = await seedPending();
		const state = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId,
			sessionId: 'sess-x'
		});
		vi.stubGlobal('fetch', xFetch());
		const url = new URL(
			`http://localhost/api/connections/x/callback?code=CODE&state=${encodeURIComponent(state)}`
		);
		const out = await redirected(() =>
			xCallback({
				url,
				locals: { db, env: TEST_ENV },
				cookies: { get: () => 'sess-x' }
			} as never)
		);
		expect(out.status).toBe(302);
		expect(out.location).toContain('connected=x');
		const rows = await db.select().from(connections).where(eq(connections.userId, userId));
		expect(rows).toHaveLength(1);
		expect(rows[0].platform).toBe('x');
		expect(rows[0].handle).toBe('@xuser');
		const creds = await decryptJson<ConnectionCredentials>(
			rows[0].credentialsEncrypted,
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		expect(creds.accessToken).toBe('x-at');
		expect(creds.refreshToken).toBe('x-rt');
		expect(creds.xUserId).toBe('99');
		expect(creds.xUsername).toBe('xuser');
	});

	it('keeps one canonical connection when first-connect callbacks overlap', async () => {
		const now = new Date();
		const raceUserId = newId();
		await db.insert(users).values({
			id: raceUserId,
			email: `${raceUserId}@localhost`,
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		const pendingIds = await Promise.all([seedPending(raceUserId), seedPending(raceUserId)]);
		const states = await Promise.all(
			pendingIds.map((pendingId) =>
				bindOAuthState({
					secret: TEST_ENV.AUTH_SECRET!,
					pendingId,
					sessionId: 'sess-race'
				})
			)
		);
		let exchanges = 0;
		let releaseExchanges: () => void = () => {};
		const bothExchanging = new Promise<void>((resolve) => {
			releaseExchanges = resolve;
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: unknown, init?: RequestInit) => {
				const url = String(input);
				if (url.includes('/2/oauth2/token')) {
					exchanges++;
					if (exchanges === 2) releaseExchanges();
					await bothExchanging;
					const body = String((init?.body as URLSearchParams)?.toString?.() ?? init?.body ?? '');
					expect(body).toContain('code_verifier=VERIFIER-123');
					return Response.json({
						access_token: 'x-at',
						refresh_token: 'x-rt',
						expires_in: 7200,
						scope: 'tweet.read tweet.write users.read offline.access media.write'
					});
				}
				if (url.includes('/2/users/me')) {
					return Response.json({ data: { id: '99', username: 'xuser', name: 'X User' } });
				}
				return new Response('unmocked', { status: 404 });
			})
		);
		const responses = await Promise.all(
			states.map((state) =>
				redirected(() =>
					xCallback({
						url: new URL(
							`http://localhost/api/connections/x/callback?code=CODE&state=${encodeURIComponent(state)}`
						),
						locals: { db, env: TEST_ENV },
						cookies: { get: () => 'sess-race' }
					} as never)
				)
			)
		);
		expect(
			responses.every(
				(response) => response.status === 302 && response.location.includes('connected=x')
			)
		).toBe(true);
		const rows = await db.select().from(connections).where(eq(connections.userId, raceUserId));
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0].metaJson)).toMatchObject({ xUserId: '99' });
	});

	it('keeps a different known account with the same handle on its own row', async () => {
		const now = new Date();
		const isolatedUserId = newId();
		await db.insert(users).values({
			id: isolatedUserId,
			email: `${isolatedUserId}@localhost`,
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		const originalId = newId();
		const originalCiphertext = await encryptJson(
			{ accessToken: 'original-account-token', xUserId: '42' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		await db.insert(connections).values({
			id: originalId,
			userId: isolatedUserId,
			platform: 'x',
			handle: '@xuser',
			credentialsEncrypted: originalCiphertext,
			metaJson: JSON.stringify({ xUserId: '42' }),
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		const pendingId = await seedPending(isolatedUserId);
		const state = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId,
			sessionId: 'sess-x'
		});
		vi.stubGlobal('fetch', xFetch());
		const url = new URL(
			`http://localhost/api/connections/x/callback?code=CODE&state=${encodeURIComponent(state)}`
		);
		await redirected(() =>
			xCallback({
				url,
				locals: { db, env: TEST_ENV },
				cookies: { get: () => 'sess-x' }
			} as never)
		);
		const rows = await db.select().from(connections).where(eq(connections.userId, isolatedUserId));
		expect(rows).toHaveLength(2);
		const original = rows.find((row) => row.id === originalId)!;
		expect(original.credentialsEncrypted).toBe(originalCiphertext);
		expect(JSON.parse(original.metaJson)).toEqual({ xUserId: '42' });
	});

	it('rejects a state bound to another session', async () => {
		const pendingId = await seedPending();
		const state = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId,
			sessionId: 'sess-x'
		});
		vi.stubGlobal('fetch', xFetch());
		const url = new URL(
			`http://localhost/api/connections/x/callback?code=CODE&state=${encodeURIComponent(state)}`
		);
		const out = await redirected(() =>
			xCallback({
				url,
				locals: { db, env: TEST_ENV },
				cookies: { get: () => 'other-session' }
			} as never)
		);
		expect(out.status).toBe(302);
		expect(out.location).toContain('oauth_expired');
	});

	it('rejects a reconnect write after another reconnect changed the observed row', async () => {
		const now = new Date();
		const id = newId();
		const originalCiphertext = await encryptJson(
			{ accessToken: 'first', xUserId: '42' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		await db.insert(connections).values({
			id,
			userId,
			platform: 'x',
			handle: '@owner',
			credentialsEncrypted: originalCiphertext,
			metaJson: JSON.stringify({ xUserId: '42' }),
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		const [observed] = await db.select().from(connections).where(eq(connections.id, id));
		const winner = await encryptJson(
			{ accessToken: 'winner', xUserId: '42' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		await db
			.update(connections)
			.set({ credentialsEncrypted: winner, updatedAt: new Date(now.getTime() + 1) })
			.where(eq(connections.id, id));
		const delayed = await updateConnectionIfSnapshot(db, observed, {
			credentialsEncrypted: await encryptJson(
				{ accessToken: 'stale', xUserId: '42' },
				TEST_ENV.APP_ENCRYPTION_KEY
			),
			updatedAt: new Date()
		});
		expect(delayed).toBeNull();
		const [after] = await db.select().from(connections).where(eq(connections.id, id));
		expect(after.credentialsEncrypted).toBe(winner);
	});

	it('fences legacy identity repair against a delivery inserted after preflight', async () => {
		const now = new Date();
		const id = newId();
		const originalCiphertext = await encryptJson(
			{ accessToken: 'legacy', xUserId: undefined },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		await db.insert(connections).values({
			id,
			userId,
			platform: 'x',
			handle: '@owner',
			credentialsEncrypted: originalCiphertext,
			metaJson: '{}',
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		const [observed] = await db.select().from(connections).where(eq(connections.id, id));
		const noDelivery = noPotentialDeliveryCondition(db, id);
		const draftId = newId();
		await db.insert(drafts).values({
			id: draftId,
			userId,
			baseBody: 'approved copy',
			createdAt: now,
			updatedAt: now
		});
		await db.insert(publishTargets).values({
			id: newId(),
			draftId,
			connectionId: id,
			status: 'scheduled',
			attemptCount: 0,
			createdAt: now,
			updatedAt: now
		});

		const delayed = await updateConnectionIfSnapshot(
			db,
			observed,
			{ metaJson: JSON.stringify({ xUserId: '42' }), updatedAt: new Date() },
			noDelivery
		);

		expect(delayed).toBeNull();
		const [after] = await db.select().from(connections).where(eq(connections.id, id));
		expect(after.metaJson).toBe('{}');
		await db.delete(connections).where(eq(connections.id, id));
	});

	it('refuses a pending row that belongs to another provider', async () => {
		// The state is valid and bound to this session, but the pending row was
		// started by the Threads flow: redeeming it here would store Threads
		// credentials as an X connection.
		const pendingId = await seedPending();
		await db
			.update(oauthPending)
			.set({ instanceUrl: 'threads' })
			.where(eq(oauthPending.id, pendingId));
		const state = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId,
			sessionId: 'sess-x'
		});
		vi.stubGlobal('fetch', xFetch());
		const url = new URL(
			`http://localhost/api/connections/x/callback?code=CODE&state=${encodeURIComponent(state)}`
		);
		const out = await redirected(() =>
			xCallback({
				url,
				locals: { db, env: TEST_ENV },
				cookies: { get: () => 'sess-x' }
			} as never)
		);
		expect(out.status).toBe(302);
		expect(out.location).toContain('oauth_expired');
		// The mismatched pending row is cleaned up rather than left to expire.
		expect(await db.select().from(oauthPending).where(eq(oauthPending.id, pendingId))).toHaveLength(
			0
		);
		const conns = await db.select().from(connections).where(eq(connections.userId, userId));
		// No Threads credentials smuggled into a connection row; only the X row
		// the earlier case created.
		expect(conns.filter((c) => c.platform === 'threads')).toHaveLength(0);
		expect(conns.filter((c) => c.platform === 'x')).toHaveLength(2);
	});
});
