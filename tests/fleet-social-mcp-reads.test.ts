import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { connections, drafts, publishTargets, users } from '$lib/server/db/schema';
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
	const url = new URL('/api/mcp/drafts', endpoint);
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
			params: { view: 'drafts' },
			url
		} as never)) as Response;
		expect(response.status).toBe(403);
	}
	const anonymous = (await GET({
		locals: { user: null },
		params: { view: 'drafts' },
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

		await server.connect(serverTransport);
		await client.connect(clientTransport);
		const tools = (await client.listTools()).tools;
		expect(tools.length).toBe(10);
		expect(
			tools.filter((tool) => tool.annotations?.readOnlyHint === false).map((tool) => tool.name)
		).toEqual(['schedule_approved_draft']);

		const draftResult = await client.callTool({
			name: 'list_fleet_social_drafts',
			arguments: { limit: 1 }
		});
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
		expect(tools).toHaveLength(7);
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
