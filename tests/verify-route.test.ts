import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { connections, users } from '$lib/server/db/schema';
import { newId, type AppDb } from '$lib/server/db/client';
import { TEST_ENV, createTestDb } from '$lib/server/db/test';
import { decryptJson, encryptJson } from '$lib/server/crypto';
import { POST as verifyPOST } from '../src/routes/api/connections/[id]/verify/+server';

/**
 * Two rules this route has to keep: it is session-only (it refreshes and stores
 * credentials, which a leaked API key must not be able to do — docs/api.md
 * promises as much), and its authorisation runs *before* the provider call, so
 * a rejected caller can never expire a row.
 */
describe('POST /api/connections/[id]/verify — session only, gate before write', () => {
	let db: AppDb;
	let close: () => void;
	let ownerId: string;
	let strangerId: string;

	async function addConnection(
		owner: string,
		overrides: Partial<typeof connections.$inferInsert> = {}
	) {
		const id = newId();
		const now = new Date();
		await db.insert(connections).values({
			id,
			userId: owner,
			platform: 'mastodon',
			handle: `acct-${id.slice(0, 8)}@example.social`,
			credentialsEncrypted: 'enc',
			status: 'active',
			createdAt: now,
			updatedAt: now,
			...overrides
		});
		return id;
	}

	const locals = (
		authMethod: 'session' | 'bearer',
		user = ownerId,
		scopes: string[] | null = null
	) => ({
		db,
		user: {
			id: user,
			email: `${user}@localhost`,
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		},
		authMethod,
		apiKeyScopes: scopes,
		env: TEST_ENV
	});
	const verify = (id: string, user = ownerId) =>
		verifyPOST({ params: { id }, locals: locals('session', user) } as never) as Promise<Response>;
	const verifyWithKey = (id: string, scopes: string[], user = ownerId) =>
		verifyPOST({
			params: { id },
			locals: locals('bearer', user, scopes)
		} as never) as Promise<Response>;
	const statusOf = async (id: string) =>
		(await db.select().from(connections).where(eq(connections.id, id)))[0];

	beforeAll(async () => {
		const ctx = await createTestDb();
		db = ctx.db;
		close = ctx.close;
		ownerId = newId();
		strangerId = newId();
		const now = new Date();
		for (const id of [ownerId, strangerId]) {
			await db.insert(users).values({
				id,
				email: `${id}@localhost`,
				passwordHash: 'x',
				timezone: 'UTC',
				createdAt: now,
				updatedAt: now
			});
		}
	});
	afterAll(() => {
		vi.unstubAllGlobals();
		close();
	});

	it('refuses every API key, whatever its scopes, and leaves the row untouched', async () => {
		const conn = await addConnection(ownerId);
		const before = await statusOf(conn);

		for (const scopes of [['read'], ['write'], ['read', 'write']]) {
			const res = await verifyWithKey(conn, scopes);
			expect(res.status, `scopes ${scopes.join('+')}`).toBe(401);
		}
		const after = await statusOf(conn);
		expect(after.status).toBe('active');
		// Not even the timestamp moved: a rejected gate must not reach the DB.
		expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
	});

	it('404s an unknown id and another user’s row for a session', async () => {
		expect((await verify(newId())).status).toBe(404);
		const stranger = await addConnection(strangerId);
		expect((await verify(stranger)).status).toBe(404);
		expect((await statusOf(stranger)).status).toBe('active');
	});

	it('still expires the row on a real provider auth failure', async () => {
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'dead-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('revoked', { status: 401 }))
		);

		const res = await verify(conn);

		expect(res.status).toBe(401);
		expect((await statusOf(conn)).status).toBe('expired');
		vi.unstubAllGlobals();
	});

	it('marks the row active again when the provider accepts the token', async () => {
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'good-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ id: '1', username: 'me', display_name: 'Me' }))
		);

		const res = await verify(conn);

		expect(res.status).toBe(200);
		expect((await statusOf(conn)).status).toBe('active');
		vi.unstubAllGlobals();
	});

	it('reports a conflict when the account changes during provider verification', async () => {
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'old-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		const replacement = await encryptJson(
			{ instanceUrl: 'https://mastodon.example', accessToken: 'replacement-token' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				await db
					.update(connections)
					.set({ credentialsEncrypted: replacement, status: 'expired', updatedAt: new Date() })
					.where(eq(connections.id, conn));
				return Response.json({ id: '1', username: 'me', display_name: 'Me' });
			})
		);

		const res = await verify(conn);

		expect(res.status).toBe(409);
		expect(await statusOf(conn)).toMatchObject({
			status: 'expired',
			credentialsEncrypted: replacement
		});
		vi.unstubAllGlobals();
	});

	it.each([false, true])(
		'syncs a verified Threads account id (missing metadata: %s)',
		async (missingMetadata) => {
			const conn = await addConnection(ownerId, {
				platform: 'threads',
				handle: '@owner',
				credentialsEncrypted: await encryptJson(
					{
						accessToken: 'threads-token',
						threadsUserId: 'old-id',
						threadsUsername: 'owner',
						expiresAt: Date.now() - 60_000
					},
					TEST_ENV.APP_ENCRYPTION_KEY
				),
				metaJson: missingMetadata
					? '{}'
					: JSON.stringify({ threadsUserId: 'old-id', maxCharacters: 500, keep: 'value' })
			});
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: RequestInfo | URL) =>
					String(input).includes('refresh_access_token')
						? Response.json({ access_token: 'refreshed-token', expires_in: 5184000 })
						: Response.json({ id: 'verified-id', username: 'owner', name: 'Owner' })
				)
			);

			const res = await verify(conn);
			expect(res.status).toBe(200);
			const row = await statusOf(conn);
			const metadata = JSON.parse(row.metaJson ?? '{}') as Record<string, unknown>;
			expect(metadata).toMatchObject({
				threadsUserId: 'verified-id',
				...(!missingMetadata ? { maxCharacters: 500, keep: 'value' } : {})
			});
			const credentials = await decryptJson<{ threadsUserId?: string }>(
				row.credentialsEncrypted,
				TEST_ENV.APP_ENCRYPTION_KEY
			);
			expect(credentials.threadsUserId).toBe('verified-id');
			vi.unstubAllGlobals();
		}
	);

	it('does not expire replacement credentials after a delayed Threads refresh rejection', async () => {
		const conn = await addConnection(ownerId, {
			platform: 'threads',
			credentialsEncrypted: await encryptJson(
				{ accessToken: 'old-token', threadsUserId: 'same-account', expiresAt: Date.now() - 60_000 },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		const replacement = await encryptJson(
			{ accessToken: 'replacement-token', threadsUserId: 'same-account' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).includes('refresh_access_token')) {
					await db
						.update(connections)
						.set({ credentialsEncrypted: replacement, updatedAt: new Date() })
						.where(eq(connections.id, conn));
					return Response.json({ error: { message: 'expired' } }, { status: 401 });
				}
				return Response.json({ id: 'same-account', username: 'owner' });
			})
		);

		const res = await verify(conn);
		expect(res.status).toBe(409);
		expect(await statusOf(conn)).toMatchObject({
			status: 'active',
			credentialsEncrypted: replacement
		});
		vi.unstubAllGlobals();
	});
});
