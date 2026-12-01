import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type Client } from '@libsql/client/node';
import { handle } from '../src/hooks.server';
import { GET as workspaceGET } from '../src/routes/api/mcp/[view]/+server';
import { createD1Db } from '$lib/server/db/client';
import { rotateTickToken } from '$lib/server/tick-token';
import { revokeScheduleToken, rotateScheduleToken } from '$lib/server/schedule-token';
import { ensureSchema } from '$lib/server/db/init-sql';
import { rotateApiKey } from '$lib/server/api-keys';
import { users } from '$lib/server/db/schema';

/**
 * The authorization boundary around /api/internal/tick, exercised through the
 * real hook.
 *
 * Two credentials can reach the tick, and they are not interchangeable:
 *
 *   - SCHEDULER_SECRET / API_TOKEN (env) reach every internal path, as before;
 *   - the token minted in Settings reaches the tick *only*, never
 *     /api/internal/publish, which can publish a specific draft on demand.
 *
 * A hook is the only place that decision lives, so this test drives the hook
 * rather than the endpoints.
 */

/** D1-shaped shim over in-memory SQLite: the hook builds its own drizzle handle. */
function d1Shim(client: Client): D1Database {
	const rows = async (sql: string, args: unknown[] = []) =>
		(await client.execute({ sql, args: args as never })) as unknown as { rows: unknown[] };
	return {
		exec: (sql: string) => client.executeMultiple(sql) as unknown as Promise<unknown>,
		prepare: (sql: string) => {
			const stmt = (bindArgs: unknown[] = []) => ({
				run: () => client.execute({ sql, args: bindArgs as never }) as Promise<unknown>,
				all: async () => ({ results: (await rows(sql, bindArgs)).rows, success: true, meta: {} }),
				// Drizzle's D1 driver reads rows positionally through `raw()`.
				raw: async () =>
					(await rows(sql, bindArgs)).rows.map((row) =>
						Object.values(row as Record<string, unknown>)
					),
				first: async () => (await rows(sql, bindArgs)).rows[0] ?? null,
				bind: (...args: unknown[]) => stmt(args)
			});
			return stmt();
		}
	} as unknown as D1Database;
}

const SCHEDULER_SECRET = 'scheduler-secret-0123456789abcdef';
const API_TOKEN = 'api-token-0123456789abcdef';

describe('bearer authorization in the request hook', () => {
	let client: Client;
	let binding: D1Database;
	let tickToken = '';
	let scheduleKey = '';
	let scheduleToken = '';
	let close: () => void;

	beforeAll(async () => {
		client = createClient({ url: ':memory:' });
		close = () => client.close();
		binding = d1Shim(client);
		await ensureSchema(binding);
		const db = createD1Db(binding);
		tickToken = (await rotateTickToken(db)).token;
		scheduleToken = (await rotateScheduleToken(db)).token;
		const now = new Date();
		await db.insert(users).values({
			id: 'test-owner',
			email: 'owner@localhost',
			passwordHash: 'not-used',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		scheduleKey = (await rotateApiKey(db, 'test-owner', ['schedule'])).raw;
	});
	afterAll(() => close());

	/** Call the hook the way SvelteKit would, and report whether it resolved. */
	async function request(
		path: string,
		bearer?: string,
		method = 'POST',
		routeId = path,
		workspaceView?: string
	): Promise<{ bypassed: boolean; status: number; body: string }> {
		let bypassed = false;
		const url = new URL(`https://cogsend.example.com${path}`);
		const response = await handle({
			event: {
				url,
				request: new Request(url, {
					method,
					headers: bearer ? { Authorization: `Bearer ${bearer}` } : {}
				}),
				cookies: {
					get: () => undefined,
					set: () => {},
					delete: () => {},
					getAll: () => [],
					serialize: () => ''
				},
				locals: {},
				platform: {
					env: {
						DB: binding,
						APP_URL: 'https://cogsend.example.com',
						APP_ENCRYPTION_KEY: 'feedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedface',
						SCHEDULER_SECRET,
						API_TOKEN,
						// See tests/rate-limit.test.ts: the binding keeps the hook off its
						// dev-only memory fallback warning.
						MEDIA: {}
					},
					ctx: { waitUntil: () => {}, passThroughOnException: () => {} }
				},
				fetch: async () => new Response('ok'),
				params: workspaceView ? { view: workspaceView } : {},
				route: { id: routeId },
				setHeaders: {}
			},
			// The hook is what we are testing: reaching this means the request was
			// authorized and handed to the route.
			resolve: async (event: Parameters<typeof workspaceGET>[0]) => {
				bypassed = true;
				if (workspaceView) return workspaceGET(event);
				return new Response('routed', { status: 200 });
			}
		} as never);
		return { bypassed, status: response.status, body: await response.text() };
	}

	it('limits a schedule key to approval reads and approved schedule requests', async () => {
		const draft = '/api/drafts/example';
		const route = '/api/drafts/[id]';
		expect(await request(draft + '?view=approval', scheduleKey, 'GET', route)).toMatchObject({
			status: 200,
			bypassed: true
		});
		expect(
			await request(draft + '/schedule', scheduleKey, 'POST', route + '/schedule')
		).toMatchObject({ status: 200, bypassed: true });
		expect(await request(draft, scheduleKey, 'GET', route)).toMatchObject({
			status: 403,
			bypassed: false
		});
		expect(
			await request(draft + '/publish', scheduleKey, 'POST', route + '/publish')
		).toMatchObject({ status: 403, bypassed: false });
	});

	it('limits the separate scheduling token to the exact approval and schedule routes', async () => {
		const draft = '/api/drafts/example';
		const route = '/api/drafts/[id]';
		expect(await request(draft + '?view=approval', scheduleToken, 'GET', route)).toMatchObject({
			status: 200,
			bypassed: true
		});
		expect(
			await request(draft + '/schedule', scheduleToken, 'POST', route + '/schedule')
		).toMatchObject({ status: 200, bypassed: true });
		for (const [path, method, routeId] of [
			[draft, 'GET', route],
			[draft + '?view=approval&extra=1', 'GET', route],
			[draft + '?view=content', 'GET', route],
			[draft + '/schedule?extra=1', 'POST', route + '/schedule'],
			[draft + '/schedule', 'GET', route + '/schedule'],
			[draft + '/publish', 'POST', route + '/publish'],
			['/api/account', 'GET', '/api/account']
		] as const) {
			expect(await request(path, scheduleToken, method, routeId)).toMatchObject({
				status: 403,
				bypassed: false
			});
		}
	});

	it('returns authentication failure for invalid scheduling tokens and preserves legacy keys', async () => {
		const invalid = 'sched_' + 'f'.repeat(64);
		expect((await request('/api/drafts', invalid, 'GET', '/api/drafts')).status).toBe(401);
		expect(
			(await request('/api/drafts/example?view=approval', invalid, 'GET', '/api/drafts/[id]'))
				.status
		).toBe(401);
		await revokeScheduleToken(createD1Db(binding));
		expect((await request('/api/drafts', scheduleToken, 'GET', '/api/drafts')).status).toBe(401);
		expect(
			await request('/api/drafts/example?view=approval', scheduleKey, 'GET', '/api/drafts/[id]')
		).toMatchObject({
			status: 200,
			bypassed: true
		});
	});

	it('lets the Settings token reach the tick', async () => {
		const result = await request('/api/internal/tick', tickToken);
		expect(result.bypassed).toBe(true);
		expect(result.status).toBe(200);
	});

	it('does not let the Settings token reach /api/internal/publish', async () => {
		const result = await request('/api/internal/publish', tickToken);
		expect(result.bypassed).toBe(false);
		expect(result.status).toBe(401);
	});

	it('still lets the env secrets reach both, as before', async () => {
		expect((await request('/api/internal/tick', SCHEDULER_SECRET)).bypassed).toBe(true);
		expect((await request('/api/internal/publish', SCHEDULER_SECRET)).bypassed).toBe(true);
		expect((await request('/api/internal/publish', API_TOKEN)).bypassed).toBe(true);
	});

	it('rejects nonsense, an absent token, and a revoked token', async () => {
		expect((await request('/api/internal/tick')).status).toBe(401);
		expect((await request('/api/internal/tick', 'tick_' + 'f'.repeat(64))).status).toBe(401);
		expect((await request('/api/internal/tick', 'wrong-token')).status).toBe(401);
	});

	it('allows workspace MCP reads only for a currently valid read-only bearer', async () => {
		const route = '/api/mcp/[view]';
		const drafts = '/api/mcp/drafts';
		expect(await request(drafts, undefined, 'GET', route, 'drafts')).toMatchObject({
			status: 401,
			bypassed: false
		});
		expect(await request(drafts, API_TOKEN, 'GET', route, 'drafts')).toMatchObject({
			status: 403,
			bypassed: true
		});
		expect(await request(drafts, scheduleKey, 'GET', route, 'drafts')).toMatchObject({
			status: 403,
			bypassed: false
		});

		const db = createD1Db(binding);
		const key = (await rotateApiKey(db, 'test-owner', ['read'])).raw;
		const result = await request(drafts, key, 'GET', route, 'drafts');
		expect(result.status).toBe(200);
		expect(JSON.parse(result.body)).toEqual({ drafts: [], hasMore: false });
		expect((await request('/api/mcp/unknown', key, 'GET', route, 'unknown')).status).toBe(404);

		const fullKey = (await rotateApiKey(db, 'test-owner', ['read', 'write'])).raw;
		expect((await request(drafts, fullKey, 'GET', route, 'drafts')).status).toBe(403);
		expect((await request(drafts, key, 'GET', route, 'drafts')).status).toBe(401);
	});
});
