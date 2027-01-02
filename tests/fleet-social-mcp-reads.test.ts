import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { connections, draftVariants, drafts, publishTargets, users } from '$lib/server/db/schema';
import { createTestDb, TEST_ENV } from '$lib/server/db/test';
import { buildFleetSocialMcp } from '../scripts/fleet-social-mcp.mjs';
import { GET } from '../src/routes/api/mcp/[view]/+server';

const endpoint = 'https://social.invalid';
const readToken = 'cog_' + 'a'.repeat(64);
const scheduleToken = 'sched_' + 'b'.repeat(64);

it('rejects other grants before querying the workspace', async () => {
	const user = {
		id: 'owner',
		email: 'owner@example.test',
		timezone: 'UTC',
		totpEnabled: true,
		mfaVerified: true
	};
	const url = new URL('/api/mcp/draft?draftId=owner-draft', endpoint);
	const grants = [
		{ authMethod: 'bearer', apiKeyScopes: ['read', 'write'] },
		{ authMethod: 'bearer', apiKeyScopes: ['write'] },
		{ authMethod: 'bearer', apiKeyScopes: ['intake'] },
		{ authMethod: 'bearer', apiKeyScopes: ['schedule'] },
		{ authMethod: 'bearer', apiKeyScopes: null },
		{ authMethod: 'session', apiKeyScopes: null },
		{ authMethod: 'access', apiKeyScopes: null }
	];
	for (const grant of grants) {
		const response = (await GET({
			locals: { user, ...grant },
			params: { view: 'draft' },
			url
		} as never)) as Response;
		expect(response.status).toBe(403);
	}
	const anonymous = (await GET({
		locals: { user: null },
		params: { view: 'draft' },
		url
	} as never)) as Response;
	expect(anonymous.status).toBe(401);
});

it('returns owner-scoped, bounded workspace data over MCP with its own credential', async () => {
	const { db, close } = await createTestDb();
	const now = new Date();
	const scheduledFor = new Date(now.getTime() + 60_000);
	const user = {
		id: 'owner',
		email: 'owner@example.test',
		timezone: 'UTC',
		totpEnabled: true,
		mfaVerified: true
	};
	const requested: string[] = [];
	const server = buildFleetSocialMcp({
		baseUrl: endpoint,
		readToken,
		token: scheduleToken,
		fetchImpl: async (input, init) => {
			const url = new URL(String(input));
			const request = new Request(url, init);
			expect(request.method).toBe('GET');
			expect(request.headers.get('authorization')).toBe('Bearer ' + readToken);
			requested.push(url.pathname + url.search);
			const view = url.pathname.split('/').at(-1);
			const response = (await GET({
				locals: { db, env: TEST_ENV, user, authMethod: 'bearer', apiKeyScopes: ['read'] },
				params: { view },
				url
			} as never)) as Response;
			expect(response.headers.get('cache-control')).toBe('private, no-store');
			return response;
		}
	});
	const client = new Client({ name: 'fleet-social-reads-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	try {
		for (const [id, email] of [
			[user.id, user.email],
			['other', 'other@example.test']
		]) {
			await db.insert(users).values({
				id,
				email,
				passwordHash: 'fixture',
				timezone: 'UTC',
				createdAt: now,
				updatedAt: now
			});
			await db.insert(connections).values({
				id: id + '-connection',
				userId: id,
				platform: 'mastodon',
				handle: id + '@example.social',
				credentialsEncrypted: 'private-mcp-credential',
				status: 'active',
				createdAt: now,
				updatedAt: now
			});
			await db.insert(drafts).values({
				id: id + '-draft',
				userId: id,
				title: id + ' draft title',
				baseBody: 'private-mcp-copy',
				status: 'scheduled',
				createdAt: now,
				updatedAt: now
			});
			await db.insert(draftVariants).values({
				id: id + '-variant',
				draftId: id + '-draft',
				platform: 'mastodon',
				body: id + '-variant-copy',
				optionsJson: JSON.stringify({
					threadSegments: [id + '-thread', ''],
					spoilerText: 'draft warning',
					notForRead: 'private-mcp-unrelated-settings'
				}),
				createdAt: now,
				updatedAt: now
			});
			await db.insert(publishTargets).values({
				id: id + '-delivery',
				draftId: id + '-draft',
				connectionId: id + '-connection',
				status: 'scheduled',
				scheduledFor,
				errorMessage: 'private-mcp-provider-error',
				createdAt: now,
				updatedAt: now
			});
		}

		await db.insert(draftVariants).values({
			id: 'owner-x',
			draftId: 'owner-draft',
			platform: 'x',
			body: null,
			optionsJson: '{}',
			createdAt: now,
			updatedAt: now
		});
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		const tools = (await client.listTools()).tools;
		expect(tools.length).toBe(4);
		for (const tool of tools.filter((t) => t.annotations?.readOnlyHint)) {
			expect(JSON.stringify(tool.inputSchema.properties)).not.toContain('"$schema"');
			expect(JSON.stringify(tool.outputSchema ?? {})).not.toContain('"$schema"');
			expect(JSON.stringify(tool)).not.toContain('"$ref"');
		}
		expect(
			tools.filter((tool) => tool.annotations?.readOnlyHint === false).map((tool) => tool.name)
		).toEqual(['schedule_approved_draft']);

		const draftResult = await client.callTool({
			name: 'read_fleet_social',
			arguments: { drafts: { limit: 1 } }
		});
		const [saved] = await db
			.select({ updatedAt: drafts.updatedAt })
			.from(drafts)
			.where(eq(drafts.id, 'owner-draft'));
		const baseCopy = await client.callTool({
			name: 'get_fleet_social_draft',
			arguments: { draftId: 'owner-draft' }
		});
		const expectedBase = {
			draft: {
				id: 'owner-draft',
				title: 'owner draft title',
				projectId: null,
				baseBody: 'private-mcp-copy',
				status: 'scheduled',
				updatedAt: saved.updatedAt.toISOString()
			},
			variantPlatforms: ['x', 'mastodon'],
			variant: null
		};
		expect(baseCopy.structuredContent).toEqual(expectedBase);
		const mastodon = await client.callTool({
			name: 'get_fleet_social_draft',
			arguments: { draftId: 'owner-draft', platform: 'mastodon' }
		});
		expect(mastodon.structuredContent).toEqual({
			...expectedBase,
			variant: {
				platform: 'mastodon',
				body: 'owner-variant-copy',
				threadSegments: ['owner-thread', ''],
				contentWarning: 'draft warning'
			}
		});
		for (const platform of ['x', 'instagram']) {
			const result = await client.callTool({
				name: 'get_fleet_social_draft',
				arguments: { draftId: 'owner-draft', platform }
			});
			expect(result.structuredContent).toEqual({
				...expectedBase,
				variant:
					platform === 'x'
						? { platform, body: null, threadSegments: [], contentWarning: null }
						: null
			});
		}
		const denied = [];
		for (const draftId of ['other-draft', 'unknown-draft']) {
			const result = await client.callTool({
				name: 'get_fleet_social_draft',
				arguments: { draftId, platform: 'mastodon' }
			});
			expect(result.isError).toBe(true);
			denied.push(result);
		}
		expect(denied[0]).toEqual(denied[1]);
		expect(JSON.stringify(denied)).not.toMatch(/other-(draft|variant|thread)/);
		const invalid = await client.callTool({
			name: 'get_fleet_social_draft',
			arguments: { draftId: '../owner-draft' }
		});
		expect(invalid.isError).toBe(true);
		const queueResult = await client.callTool({
			name: 'list_fleet_social_delivery_queue',
			arguments: {}
		});
		await db.insert(drafts).values({
			id: 'owner-failed-draft',
			userId: user.id,
			baseBody: 'private-mcp-copy',
			status: 'failed',
			createdAt: now,
			updatedAt: now
		});
		await db.insert(publishTargets).values({
			id: 'owner-failed-delivery',
			draftId: 'owner-failed-draft',
			connectionId: 'owner-connection',
			status: 'failed',
			errorMessage: 'private-mcp-provider-error',
			createdAt: now,
			updatedAt: now
		});
		const insightResult = await client.callTool({
			name: 'get_fleet_social_delivery_insights',
			arguments: { days: 90 }
		});
		const accountsResult = await client.callTool({
			name: 'list_fleet_social_connections',
			arguments: {}
		});
		expect(draftResult.structuredContent).toMatchObject({
			drafts: [{ id: 'owner-draft', title: 'owner draft title', status: 'scheduled' }],
			hasMore: false
		});
		expect(queueResult.structuredContent).toMatchObject({
			targets: [
				{
					id: 'owner-delivery',
					draftId: 'owner-draft',
					connectionId: 'owner-connection',
					scheduledFor: scheduledFor.toISOString()
				}
			],
			hasMore: false
		});
		expect(insightResult.structuredContent).toMatchObject({
			range: { days: 90, bucket: 'week' },
			totals: { scheduled: 1, failed: 1 },
			failures: [{ count: 1 }]
		});
		expect(accountsResult.structuredContent).toEqual({
			connections: [
				{
					id: 'owner-connection',
					platform: 'mastodon',
					status: 'active',
					displayName: null,
					handle: 'owner@example.social'
				}
			]
		});
		expect(requested).toEqual([
			'/api/mcp/drafts?limit=1',
			'/api/mcp/draft?draftId=owner-draft',
			'/api/mcp/draft?draftId=owner-draft&platform=mastodon',
			'/api/mcp/draft?draftId=owner-draft&platform=x',
			'/api/mcp/draft?draftId=owner-draft&platform=instagram',
			'/api/mcp/draft?draftId=other-draft&platform=mastodon',
			'/api/mcp/draft?draftId=unknown-draft&platform=mastodon',
			'/api/mcp/queue?limit=10',
			'/api/mcp/insights?days=90',
			'/api/mcp/connections'
		]);
		for (const response of [draftResult, queueResult, insightResult, accountsResult]) {
			expect(response.content).toEqual([
				{ type: 'text', text: JSON.stringify(response.structuredContent) }
			]);
		}
		expect(JSON.stringify([draftResult, queueResult, insightResult, accountsResult])).not.toMatch(
			/private-mcp|other-/
		);
	} finally {
		await client.close();
		await server.close();
		close();
	}
});

it('exposes no scheduling tools when configured only with a read key', async () => {
	const server = buildFleetSocialMcp({ baseUrl: endpoint, readToken });
	const client = new Client({ name: 'fleet-social-read-only-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const tools = (await client.listTools()).tools;
		expect(tools).toHaveLength(2);
		expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
	} finally {
		await client.close();
		await server.close();
	}
	expect(() => buildFleetSocialMcp({ baseUrl: endpoint, readToken: scheduleToken })).toThrow();
	expect(() => buildFleetSocialMcp({ baseUrl: endpoint, readToken, token: readToken })).toThrow();
});

it('sanitizes transport, scope, service and schema failures in workspace reads', async () => {
	const fetchImpl = vi
		.fn<typeof fetch>()
		.mockRejectedValueOnce(new Error('private-mcp-transport'))
		.mockResolvedValueOnce(Response.json({ error: 'private-mcp-auth' }, { status: 401 }))
		.mockResolvedValueOnce(Response.json({ error: 'private-mcp-scope' }, { status: 403 }))
		.mockResolvedValueOnce(Response.json({ error: 'private-mcp-service' }, { status: 503 }))
		.mockResolvedValueOnce(Response.json({ unrecognized: 'private-mcp-schema' }));
	const server = buildFleetSocialMcp({ baseUrl: endpoint, readToken, fetchImpl });
	const client = new Client({ name: 'fleet-social-reads-error-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	try {
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		for (const message of [
			'Fleet Social workspace reads are unavailable.',
			'Fleet Social workspace reads require a valid read-only API key.',
			'Fleet Social workspace reads require a valid read-only API key.',
			'Fleet Social could not read that workspace view.',
			'Fleet Social returned an unexpected workspace response.'
		]) {
			const response = await client.callTool({ name: 'list_fleet_social_drafts', arguments: {} });
			expect(response.isError).toBe(true);
			expect(response.content).toEqual([{ type: 'text', text: message }]);
			expect(response.structuredContent).toBeUndefined();
		}
	} finally {
		await client.close();
		await server.close();
	}
});

it('rejects a well-formed exact draft response for a different requested draft or platform', async () => {
	const variant = {
		platform: 'x',
		body: 'unrequested-copy',
		threadSegments: [],
		contentWarning: null
	};
	const draft = {
		id: 'owner-draft',
		title: null,
		projectId: null,
		baseBody: 'unrequested-copy',
		status: 'draft',
		updatedAt: '2026-12-05T00:00:00.000Z'
	};
	const fetchImpl = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ draft, variantPlatforms: ['x'], variant }))
		.mockResolvedValueOnce(
			Response.json({
				draft: { ...draft, id: 'different-draft' },
				variantPlatforms: [],
				variant: null
			})
		);
	const server = buildFleetSocialMcp({ baseUrl: endpoint, readToken, fetchImpl });
	const client = new Client({ name: 'fleet-social-exact-draft-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	try {
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		for (const arguments_ of [{ draftId: draft.id, platform: 'mastodon' }, { draftId: draft.id }]) {
			const response = await client.callTool({
				name: 'get_fleet_social_draft',
				arguments: arguments_
			});
			expect(response.isError).toBe(true);
			expect(response.structuredContent).toBeUndefined();
			expect(JSON.stringify(response)).not.toContain('unrequested-copy');
		}
	} finally {
		await client.close();
		await server.close();
	}
});
