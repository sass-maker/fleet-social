import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { buildFleetSocialMcp } from '../scripts/fleet-social-mcp.mjs';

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
		.mockResolvedValueOnce(Response.json({ detail: 'not exposed' }, { status: 409 }));
	const server = buildFleetSocialMcp({
		baseUrl,
		token,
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
			'get_draft_approval',
			'schedule_approved_draft'
		]);
		const read = await client.callTool({
			name: 'get_draft_approval',
			arguments: { draftId: schedule.draftId }
		});
		expect(read.structuredContent).toEqual({ approval });
		expect(fetchImpl.mock.calls[0][0].toString()).toBe(
			baseUrl + '/api/drafts/draft-a?view=approval'
		);
		expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });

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
		expect(fetchImpl).toHaveBeenCalledTimes(3);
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
			'get_draft_approval',
			'schedule_approved_draft'
		]);
	} finally {
		await client.close();
		await server.close();
	}
});
