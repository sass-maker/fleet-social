import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureSchema } from '$lib/server/db/init-sql';

const DAY = 86_400_000;
const now = Date.now();
const recent = now - DAY;
const old = now - 31 * DAY;
const future = now + DAY;
const entrypoint = 'FleetSocialUsageAggregate';
const callerScript = `
export default {
	async fetch(request, env) {
		const path = new URL(request.url).pathname;
		if (path === '/daily') return Response.json(await env.SOURCE.daily());
		if (path === '/daily-args') return Response.json(await env.SOURCE.daily('custom'));
		if (path === '/daily-disabled') return Response.json(await env.DISABLED.daily());
		if (path === '/daily-missing') return Response.json(await env.MISSING_SCHEMA.daily());
		if (path === '/daily-reads') return Response.json(await env.PLAN.operations());
		if (path === '/plan') return Response.json(await env.PLAN.plan());
		const source = path === '/disabled' ? env.DISABLED :
			path === '/missing-schema' ? env.MISSING_SCHEMA : env.SOURCE;
		return Response.json(path === '/args' ? await source.read('caller-filter') : await source.read());
	}
};
`;

describe('private Fleet Social usage aggregate', () => {
	let mf: Miniflare;
	let db: D1Database;
	let sourceScript: string;
	let temp: string;
	const capture = async (path = '/') =>
		(await mf.dispatchFetch('https://caller.test' + path)).json();

	beforeAll(async () => {
		// Exercise the same post-build wrapper that attaches the production handlers.
		temp = mkdtempSync(join(tmpdir(), 'fleet-social-usage-'));
		mkdirSync(join(temp, '.svelte-kit/cloudflare'), { recursive: true });
		mkdirSync(join(temp, 'src/lib/server'), { recursive: true });
		writeFileSync(join(temp, 'src/lib/server/public-documents.generated.json'), '{}');
		const worker = join(temp, '.svelte-kit/cloudflare/_worker.js');
		writeFileSync(
			worker,
			"export default { fetch() { return new Response('public fixture', { status: 404 }) } };"
		);
		execFileSync(process.execPath, [resolve('scripts/wrap-worker.mjs')], { cwd: temp });
		// Inspect the exact wrapped source SQL only inside this synthetic Worker.
		sourceScript =
			readFileSync(worker, 'utf8') +
			`
export class FleetUsagePlanFixture extends FleetUsageWorkerEntrypoint {
	async operations() {
		const db = this.env.DB;
		let reads = 0, writes = 0;
		const DB = { prepare(sql) {
			return { bind(...args) {
				return { async first() {
					const result = await db.prepare(sql).bind(...args).all();
					reads += 1;
					writes += result.meta.rows_written;
					return result.results[0];
				} };
			} };
		} };
		await FleetSocialUsageAggregate.prototype.daily.call({env:{DB,FLEET_USAGE_AGGREGATE_ENABLED:'1'}});
		return {reads,writes};
	}
	async plan() {
		const end = Date.now();
		const result = await this.env.DB.prepare('EXPLAIN QUERY PLAN ' + fleetUsageSql)
			.bind(end - fleetUsageWindowMs, end).all();
		return result.results.map(row => row.detail);
	}
}
`;
		mf = new Miniflare(
			convertV4MiniflareOptions({
				workers: [
					{
						name: 'caller',
						modules: true,
						script: callerScript,
						compatibilityDate: '2026-08-17',
						serviceBindings: {
							SOURCE: { name: 'source', entrypoint },
							PLAN: { name: 'source', entrypoint: 'FleetUsagePlanFixture' },
							DISABLED: { name: 'disabled', entrypoint },
							MISSING_SCHEMA: { name: 'missing-schema', entrypoint }
						}
					},
					{
						name: 'source',
						modules: true,
						script: sourceScript,
						compatibilityDate: '2026-08-17',
						bindings: { FLEET_USAGE_AGGREGATE_ENABLED: '1' },
						d1Databases: { DB: 'usage-aggregate-fixture' }
					},
					{
						name: 'disabled',
						modules: true,
						script: sourceScript,
						compatibilityDate: '2026-08-17'
					},
					{
						name: 'missing-schema',
						modules: true,
						script: sourceScript,
						compatibilityDate: '2026-08-17',
						bindings: { FLEET_USAGE_AGGREGATE_ENABLED: '1' },
						d1Databases: { DB: 'missing-schema-fixture' }
					}
				]
			})
		);
		db = (await mf.getD1Database('DB', 'source')) as unknown as D1Database;
		await ensureSchema(db);
	}, 30_000);

	beforeEach(async () => {
		await db.prepare('DELETE FROM users').run();
	});

	afterAll(async () => {
		await mf?.dispose();
		if (temp) {
			// This directory contains only three synthetic fixture files.
			await import('node:fs/promises').then(async ({ unlink, rmdir }) => {
				await unlink(join(temp, '.svelte-kit/cloudflare/_worker.js'));
				await unlink(join(temp, 'src/lib/server/public-documents.generated.json'));
				for (const directory of [
					'.svelte-kit/cloudflare',
					'.svelte-kit',
					'src/lib/server',
					'src/lib',
					'src'
				])
					await rmdir(join(temp, directory));
				await rmdir(temp);
			});
		}
	});

	it('does not expose aggregate reads through public fetch or without the opt-in', async () => {
		// Miniflare 5.20261123.1-beta misdeclares this runtime Fetcher as a Request.
		const source = (await mf.getWorker('source')) as unknown as {
			fetch(url: string): Promise<Response>;
		};
		const response = await source.fetch('https://source.test/fleet-usage');
		expect(response.status).toBe(404);
		expect(await response.text()).toBe('public fixture');
		for (const [path, reason] of [
			['/disabled', 'disabled'],
			['/missing-schema', 'source-unavailable'],
			['/args', 'source-unavailable']
		]) {
			expect(await capture(path)).toMatchObject({
				status: 'unavailable',
				reason,
				count: null,
				actionEvents: null
			});
		}
	});

	it('exposes only the completed India day with one bounded read and no caller-controlled window', async () => {
		const end = Math.floor((now + 19_800_000) / DAY) * DAY - 19_800_000;
		const start = end - DAY;
		const date = new Date(start + 19_800_000).toISOString().slice(0, 10);
		for (const path of ['/daily-args', '/daily-disabled', '/daily-missing']) {
			expect(await capture(path)).toBeNull();
		}
		expect(await capture('/daily')).toEqual({ date, count: 0 });
		const attempts = db.prepare(
			'INSERT INTO publish_attempts(id,publish_target_id,started_at,finished_at,success,response_summary) VALUES(?,?,?,?,?,?)'
		);
		const attempt = (
			id: string,
			target: string,
			finished: number | null,
			preempted = false,
			success = 1,
			remote = target
		) =>
			attempts.bind(
				id,
				target,
				old,
				finished,
				success,
				JSON.stringify({ preempted, remotePostId: remote })
			);
		await db.batch([
			db.prepare(
				"INSERT INTO users (id,email,password_hash,created_at,updated_at) VALUES ('user','test@example.invalid','fixture',1,1)"
			),
			db.prepare(
				"INSERT INTO connections (id,user_id,platform,credentials_encrypted,created_at,updated_at) VALUES ('conn','user','mastodon','fixture',1,1)"
			),
			...[
				'start',
				'end',
				'before',
				'retry',
				'failed',
				'preempted',
				'wrong',
				'missing',
				'legacy',
				'pending'
			].flatMap((id) => [
				db
					.prepare(
						"INSERT INTO drafts(id,user_id,base_body,approved_at,approval_hash,created_at,updated_at) VALUES (?,'user','fixture',1,?,1,1)"
					)
					.bind(id, id === 'legacy' ? 'approved' : null),
				db
					.prepare(
						"INSERT INTO publish_targets(id,draft_id,connection_id,remote_post_id,status,approval_revision,created_at,updated_at) VALUES (?,?,'conn',?,?,?,1,1)"
					)
					.bind(
						id,
						id,
						id,
						id === 'pending' ? 'pending' : 'published',
						['legacy', 'missing'].includes(id) ? null : 'approved'
					)
			]),
			attempt('a', 'start', start),
			attempt('b', 'end', end),
			attempt('c', 'before', start - 1),
			attempt('d', 'before', start + 1),
			attempt('e', 'retry', start + 100),
			attempt('f', 'retry', start + 200),
			attempt('g', 'failed', start, false, 0),
			attempt('h', 'preempted', start, true),
			attempt('i', 'wrong', start, false, 1, 'other'),
			attempt('j', 'missing', start),
			attempt('k', 'legacy', end - 1),
			attempt('l', 'pending', start)
		]);
		expect(await capture('/daily')).toEqual({ date, count: 3 });
		expect(await capture('/daily-reads')).toEqual({ reads: 1, writes: 0 });
		await attempt('invalid', 'start', null).run();
		expect(await capture('/daily')).toBeNull();
		await db.prepare("DELETE FROM publish_attempts WHERE id='invalid'").run();
		await db
			.prepare(
				`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < 5001)
			INSERT INTO publish_attempts(id,publish_target_id,started_at,success)
			SELECT 'overflow-' || i, 'start', 1, 0 FROM seq`
			)
			.run();
		expect(await capture('/daily')).toBeNull();
	});

	it('reports an empty retained ledger as unknown rather than inactive', async () => {
		expect(await capture()).toMatchObject({
			format: 'app-health.fleet-social.aggregate.v1',
			source: 'fleet-social.aggregate-ledger',
			status: 'unavailable',
			reason: 'no-retained-evidence',
			count: null,
			actionEvents: 0,
			unit: 'users',
			sampled: false
		});
	});

	it('deduplicates users across retained verified sessions, draft touches and approved successful targets', async () => {
		const seedUser = (id: string) =>
			db
				.prepare(
					'INSERT INTO users (id,email,password_hash,created_at,updated_at) VALUES (?,?,?,?,?)'
				)
				.bind(id, id + '@example.invalid', 'private-fixture-password-hash', old, old);
		const seedSession = (
			id: string,
			user: string,
			verified: number,
			created: number,
			seen: number | null
		) =>
			db
				.prepare(
					'INSERT INTO sessions (id,token,user_id,expires_at,mfa_verified,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?)'
				)
				.bind(id, 'private-token-' + id, user, future, verified, created, seen);
		const seedDraft = (
			id: string,
			user: string,
			updated: number,
			approved: boolean,
			approvedAt: number | null = approved ? old : null
		) =>
			db
				.prepare(
					'INSERT INTO drafts (id,user_id,base_body,approval_hash,approved_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
				)
				.bind(
					id,
					user,
					'private fixture draft body',
					approved ? 'private-approval-hash' : null,
					approvedAt,
					old,
					updated
				);
		const seedConnection = (id: string, user: string) =>
			db
				.prepare(
					'INSERT INTO connections (id,user_id,platform,credentials_encrypted,created_at,updated_at) VALUES (?,?,?,?,?,?)'
				)
				.bind(id, user, 'mastodon', 'private-fixture-credentials', old, old);
		const seedDelivery = (
			id: string,
			draft: string,
			connection: string,
			status: string,
			updated: number,
			revision: boolean
		) =>
			db
				.prepare(
					'INSERT INTO publish_targets (id,draft_id,connection_id,status,approval_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
				)
				.bind(id, draft, connection, status, revision ? 'private-revision' : null, old, updated);
		await db.batch([
			...['account-a', 'account-b', 'account-c', 'account-d', 'account-e'].map(seedUser),
			seedSession('session-a1', 'account-a', 1, old, recent),
			seedSession('session-a2', 'account-a', 1, recent, null),
			seedSession('session-d1', 'account-d', 0, recent, recent),
			seedSession('session-d2', 'account-d', 1, old, old),
			seedSession('session-d3', 'account-d', 1, recent, future),
			seedDraft('draft-a', 'account-a', recent, false),
			seedDraft('draft-b', 'account-b', now - 30 * DAY + 60_000, false),
			seedDraft('draft-c', 'account-c', old, true),
			seedDraft('draft-d', 'account-d', old, false),
			seedDraft('draft-e', 'account-e', future, false),
			seedDraft('draft-c-pinned', 'account-c', old, false),
			seedDraft('draft-c-equal', 'account-c', old, true, recent),
			seedDraft('draft-d-late', 'account-d', old, true, recent + 1),
			seedDraft('draft-e-missing', 'account-e', old, true, null),
			seedConnection('conn-c', 'account-c'),
			seedConnection('conn-d', 'account-d'),
			seedConnection('conn-e', 'account-e'),
			seedDelivery('delivery-c', 'draft-c', 'conn-c', 'published', recent, false),
			seedDelivery('delivery-c-pinned', 'draft-c-pinned', 'conn-c', 'published', recent, true),
			seedDelivery('delivery-c-equal', 'draft-c-equal', 'conn-c', 'published', recent, false),
			seedDelivery('delivery-d-late', 'draft-d-late', 'conn-d', 'published', recent, false),
			seedDelivery('delivery-e-missing', 'draft-e-missing', 'conn-e', 'published', recent, false),
			seedDelivery('delivery-d', 'draft-d', 'conn-d', 'published', recent, false),
			seedDelivery('delivery-e', 'draft-e', 'conn-e', 'failed', recent, true),
			seedDelivery('delivery-c-old', 'draft-c', 'conn-e', 'published', old, true),
			seedDelivery('delivery-d-future', 'draft-d', 'conn-e', 'published', future, true)
		]);
		const result = (await capture()) as Record<string, unknown>;
		expect(result).toMatchObject({
			format: 'app-health.fleet-social.aggregate.v1',
			source: 'fleet-social.aggregate-ledger',
			status: 'available',
			reason: 'measured',
			unit: 'users',
			count: 3,
			actionEvents: 7,
			sampled: false
		});
		expect(Object.keys(result).sort()).toEqual(
			[
				'actionEvents',
				'count',
				'format',
				'gap',
				'observedAt',
				'reason',
				'sampled',
				'source',
				'status',
				'unit',
				'window',
				'windowEnd',
				'windowStart'
			].sort()
		);
		expect(JSON.stringify(result)).not.toMatch(
			/account-a|private-token|private fixture draft body|private-fixture-credentials/
		);
		expect(result.observedAt).toBe(result.windowEnd);
		expect(Date.parse(String(result.windowEnd)) - Date.parse(String(result.windowStart))).toBe(
			30 * DAY
		);
		expect(result.window).toBe(String(result.windowStart) + ' to ' + String(result.windowEnd));
		// Reading is side-effect free and does not manufacture any usage events.
		expect(await capture()).toMatchObject({ count: 3, actionEvents: 7 });
	});

	it('keeps current windows measurable when retained history exceeds the candidate budget', async () => {
		await db
			.prepare(
				'INSERT INTO users (id,email,password_hash,created_at,updated_at) VALUES (?,?,?,?,?)'
			)
			.bind('history-user', 'history@example.invalid', 'synthetic', old, old)
			.run();
		await db.batch([
			db
				.prepare(
					'INSERT INTO sessions (id,token,user_id,expires_at,mfa_verified,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?)'
				)
				.bind('preanalyze-session', 'preanalyze-token', 'history-user', old, 1, old, old),
			db
				.prepare('INSERT INTO drafts (id,user_id,created_at,updated_at) VALUES (?,?,?,?)')
				.bind('preanalyze-draft', 'history-user', old, old),
			db
				.prepare(
					'INSERT INTO connections (id,user_id,platform,credentials_encrypted,created_at,updated_at) VALUES (?,?,?,?,?,?)'
				)
				.bind('history-conn', 'history-user', 'mastodon', 'synthetic', old, old),
			db
				.prepare(
					'INSERT INTO publish_targets (id,draft_id,connection_id,status,approval_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
				)
				.bind(
					'preanalyze-target',
					'preanalyze-draft',
					'history-conn',
					'published',
					'synthetic-revision',
					old,
					old
				)
		]);
		await db.prepare('ANALYZE').run();
		const statistics = () =>
			db
				.prepare(
					"SELECT tbl,idx,stat FROM sqlite_stat1 WHERE tbl IN ('sessions','drafts','publish_targets') ORDER BY tbl,idx"
				)
				.all();
		const beforeHistory = (await statistics()).results;
		expect(beforeHistory.map((row) => row.tbl)).toEqual(
			expect.arrayContaining(['sessions', 'drafts', 'publish_targets'])
		);
		await db.batch([
			db
				.prepare(
					`
				WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 5001)
				INSERT INTO sessions (id,token,user_id,expires_at,mfa_verified,created_at,last_seen_at)
				SELECT 'old-' || i, 'old-token-' || i, 'history-user', ?1, 1, ?1, ?1 FROM n
			`
				)
				.bind(old),
			db
				.prepare(
					`
				WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 5001)
				INSERT INTO drafts (id,user_id,created_at,updated_at)
				SELECT 'old-draft-' || i, 'history-user', ?1, ?1 FROM n
			`
				)
				.bind(old),
			db
				.prepare(
					`
				INSERT INTO publish_targets (id,draft_id,connection_id,status,approval_revision,created_at,updated_at)
				SELECT id,id,'history-conn','published','synthetic-revision',?1,?1
				FROM drafts WHERE user_id = 'history-user' AND id LIKE 'old-draft-%'
			`
				)
				.bind(old),
			db
				.prepare(
					'INSERT INTO sessions (id,token,user_id,expires_at,mfa_verified,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?)'
				)
				.bind('recent-session', 'recent-token', 'history-user', future, 1, recent, recent),
			db
				.prepare('INSERT INTO drafts (id,user_id,created_at,updated_at) VALUES (?,?,?,?)')
				.bind('recent-draft', 'history-user', recent, recent),
			db
				.prepare(
					'INSERT INTO publish_targets (id,draft_id,connection_id,status,approval_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
				)
				.bind(
					'recent-target',
					'recent-draft',
					'history-conn',
					'published',
					'synthetic-revision',
					recent,
					recent
				)
		]);
		// The large inserts create stale statistics, not merely absent statistics.
		expect((await statistics()).results).toEqual(beforeHistory);
		for (const refreshStatistics of [false, true]) {
			if (refreshStatistics) await db.prepare('ANALYZE').run();
			const plan = await capture('/plan');
			expect(plan).toEqual(
				expect.arrayContaining([
					expect.stringMatching(
						/SEARCH sessions USING (?:COVERING )?INDEX sessions_expires_idx \(expires_at>\?\)/
					),
					expect.stringMatching(
						/SEARCH d USING (?:COVERING )?INDEX drafts_user_updated_idx \(user_id=\? AND updated_at>\? AND updated_at<\?\)/
					),
					expect.stringMatching(
						/SEARCH publish_targets USING (?:COVERING )?INDEX publish_targets_status_updated_idx \(status=\? AND updated_at>\? AND updated_at<\?\)/
					),
					expect.stringMatching(/SEARCH d USING INDEX sqlite_autoindex_drafts_1 \(id=\?\)/)
				])
			);
			expect(plan).not.toEqual(expect.arrayContaining([expect.stringMatching(/^SCAN d(?: |$)/)]));
			expect(await capture()).toMatchObject({ status: 'available', count: 1, actionEvents: 3 });
		}
	});

	it.each([
		['sessions_expires_idx', 'CREATE INDEX sessions_expires_idx ON sessions(expires_at)'],
		[
			'drafts_user_updated_idx',
			'CREATE INDEX drafts_user_updated_idx ON drafts(user_id,updated_at)'
		],
		[
			'publish_targets_status_updated_idx',
			'CREATE INDEX publish_targets_status_updated_idx ON publish_targets(status,updated_at)'
		]
	])('fails closed without required index %s', async (index, createIndex) => {
		await db.batch([
			db
				.prepare(
					'INSERT INTO users (id,email,password_hash,created_at,updated_at) VALUES (?,?,?,?,?)'
				)
				.bind('missing-index-user', 'index@example.invalid', 'synthetic', old, old),
			db
				.prepare('INSERT INTO drafts (id,user_id,created_at,updated_at) VALUES (?,?,?,?)')
				.bind('missing-index-draft', 'missing-index-user', recent, recent)
		]);
		expect(await capture()).toMatchObject({ status: 'available', count: 1, actionEvents: 1 });
		await db.prepare('DROP INDEX ' + index).run();
		try {
			expect(await capture()).toMatchObject({
				status: 'unavailable',
				reason: 'source-unavailable',
				count: null,
				actionEvents: null
			});
		} finally {
			await db.prepare(createIndex).run();
		}
	});

	it('fails closed when indexed session candidates exceed the fixed scan budget', async () => {
		await db
			.prepare(
				'INSERT INTO users (id,email,password_hash,created_at,updated_at) VALUES (?,?,?,?,?)'
			)
			.bind('cap-fixture-user', 'cap@example.invalid', 'synthetic', old, old)
			.run();
		await db
			.prepare(
				`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 5001)
			INSERT INTO sessions (id,token,user_id,expires_at,mfa_verified,created_at,last_seen_at)
			SELECT 'candidate-' || i, 'candidate-token-' || i, 'cap-fixture-user', ?1, 1, ?2, ?2 FROM n
		`
			)
			.bind(future, old)
			.run();
		expect(await capture()).toMatchObject({
			status: 'unavailable',
			reason: 'scan-limit-exceeded',
			count: null,
			actionEvents: null
		});
	});
});
