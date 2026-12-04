import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { buildFleetSocialMcp, buildFleetSocialOfflineMcp } from '../scripts/fleet-social-mcp.mjs';

it('reads approval and forwards only the approved delivery through the MCP protocol', async () => {
	const approval = {
		revision: 'a'.repeat(64),
		approvedAt: '2026-11-29T12:00:00.000Z',
		destinationIds: ['destination-a']
	};
	const schedule = {
		draftId: 'draft-a',
		approvalRevision: approval.revision,
		connectionIds: approval.destinationIds,
		runAt: '2026-12-01T10:00:00.000Z'
	};
	const baseUrl = 'https://social.invalid';
	const token = 'sched_' + 'f'.repeat(64);
	const fetchImpl = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ approval, privateField: 'not exposed' }))
		.mockResolvedValueOnce(
			Response.json({
				scheduledFor: schedule.runAt,
				targets: [{ id: 'target-a', connectionId: 'destination-a', privateField: 'not exposed' }]
			})
		)
		.mockResolvedValueOnce(
			Response.json({
				receipt: {
					approvalRevision: approval.revision,
					targets: [
						{
							connectionId: 'destination-a',
							status: 'scheduled',
							scheduledFor: schedule.runAt,
							providerError: 'not exposed'
						}
					]
				},
				privateField: 'not exposed'
			})
		)
		.mockResolvedValueOnce(Response.json({ detail: 'not exposed' }, { status: 409 }));
	const server = buildFleetSocialMcp({
		baseUrl,
		token,
		readToken: 'cog_' + 'e'.repeat(64),
		accessClientId: 'fixture-access-id',
		accessClientSecret: 'fixture-access-secret',
		fetchImpl
	});
	const client = new Client({ name: 'fleet-social-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const list = await client.listTools();
		expect(list.tools.map((tool) => tool.name)).toEqual([
			'validate_fleet_social_copy',
			'list_fleet_social_drafts',
			'list_fleet_social_delivery_queue',
			'get_fleet_social_delivery_insights',
			'list_fleet_social_connections',
			'get_draft_approval',
			'schedule_approved_draft',
			'get_approved_schedule_receipt'
		]);
		expect(
			list.tools.find((tool) => tool.name === 'get_approved_schedule_receipt')?.annotations
		).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
		const read = await client.callTool({
			name: 'get_draft_approval',
			arguments: { draftId: schedule.draftId }
		});
		expect(read.structuredContent).toEqual({ approval });
		expect(fetchImpl.mock.calls[0][0].toString()).toBe(
			baseUrl + '/api/drafts/draft-a?view=approval'
		);
		expect(fetchImpl.mock.calls[0][1]).toMatchObject({
			method: 'GET',
			redirect: 'error',
			headers: { Authorization: 'Bearer ' + token }
		});
		const queued = await client.callTool({ name: 'schedule_approved_draft', arguments: schedule });
		expect(queued.structuredContent).toEqual({
			scheduledFor: schedule.runAt,
			targets: [{ id: 'target-a', connectionId: 'destination-a' }]
		});
		const [url, options] = fetchImpl.mock.calls[1];
		expect(url.toString()).toBe(baseUrl + '/api/drafts/draft-a/schedule');
		expect(options).toMatchObject({
			method: 'POST',
			headers: {
				Authorization: 'Bearer ' + token,
				'CF-Access-Client-Id': 'fixture-access-id',
				'CF-Access-Client-Secret': 'fixture-access-secret'
			},
			redirect: 'error'
		});
		const { draftId, ...body } = schedule;
		expect(draftId).toBe('draft-a');
		expect(JSON.parse(options?.body as string)).toEqual(body);
		const receipt = await client.callTool({
			name: 'get_approved_schedule_receipt',
			arguments: { draftId: schedule.draftId, approvalRevision: approval.revision }
		});
		expect(receipt.structuredContent).toEqual({
			approvalRevision: approval.revision,
			targets: [
				{
					connectionId: 'destination-a',
					status: 'scheduled',
					scheduledFor: schedule.runAt
				}
			]
		});
		expect(JSON.stringify(receipt)).not.toContain('not exposed');
		expect(fetchImpl.mock.calls[2][0].toString()).toBe(
			baseUrl + '/api/drafts/draft-a/schedule-receipt?approvalRevision=' + approval.revision
		);
		expect(fetchImpl.mock.calls[2][1]).toMatchObject({ method: 'GET', redirect: 'error' });

		const stale = await client.callTool({ name: 'schedule_approved_draft', arguments: schedule });
		expect(stale.isError).toBe(true);
		expect(JSON.stringify(stale)).not.toContain('not exposed');
		const overCap = await client.callTool({
			name: 'schedule_approved_draft',
			arguments: {
				...schedule,
				connectionIds: Array.from({ length: 11 }, (_, index) => `destination-${index}`)
			}
		});
		expect(overCap.isError).toBe(true);
		expect(JSON.stringify(overCap)).toContain('at most 10');
		expect(fetchImpl).toHaveBeenCalledTimes(4);
	} finally {
		await client.close();
		await server.close();
	}
});

it('continues to accept existing schedule-scoped API keys', async () => {
	const server = buildFleetSocialMcp({
		baseUrl: 'https://social.invalid',
		token: 'cog_' + 'f'.repeat(64),
		fetchImpl: vi.fn<typeof fetch>()
	});
	const client = new Client({ name: 'fleet-social-legacy-key-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
			'validate_fleet_social_copy',
			'get_draft_approval',
			'schedule_approved_draft',
			'get_approved_schedule_receipt'
		]);
	} finally {
		await client.close();
		await server.close();
	}
});

it('rejects a schedule receipt for a different approval revision', async () => {
	const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
		Response.json({
			receipt: {
				approvalRevision: 'b'.repeat(64),
				targets: [{ connectionId: 'destination-a', status: 'published', scheduledFor: null }]
			}
		})
	);
	const server = buildFleetSocialMcp({
		baseUrl: 'https://social.invalid',
		token: 'sched_' + 'f'.repeat(64),
		fetchImpl
	});
	const client = new Client({ name: 'fleet-social-receipt-revision-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const result = await client.callTool({
			name: 'get_approved_schedule_receipt',
			arguments: { draftId: 'draft-a', approvalRevision: 'a'.repeat(64) }
		});
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).not.toContain('destination-a');
		expect(JSON.stringify(result)).not.toContain('published');
	} finally {
		await client.close();
		await server.close();
	}
});

it('checks platform copy limits locally and exposes no account tools in offline mode', async () => {
	const server = buildFleetSocialOfflineMcp();
	const client = new Client({ name: 'fleet-social-offline-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const tool = 'validate_fleet_social_copy';
		const list = await client.listTools();
		expect(list.tools.map((entry) => entry.name)).toEqual([tool]);
		expect(list.tools[0].annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
		const text = 'a'.repeat(301);
		const result = await client.callTool({
			name: tool,
			arguments: { text, mastodonMaxCharacters: 300 }
		});
		expect(result.structuredContent).toMatchObject({
			graphemes: 301,
			bluesky: { ok: false, length: 301, max: 300 },
			mastodon: { ok: false, length: 301, max: 300 },
			linkedin: { ok: true, length: 301, max: 3000 },
			threads: { ok: true, length: 301, max: 500 },
			x: { ok: false, length: 301, max: 280 }
		});
		expect(JSON.stringify(result)).not.toContain(text);
		const tooLong = await client.callTool({
			name: tool,
			arguments: { text: 'a'.repeat(20_001) }
		});
		expect(tooLong.isError).toBe(true);
	} finally {
		await client.close();
		await server.close();
	}
});
