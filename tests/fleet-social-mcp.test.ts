import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { joinThreadTexts, resolvePublishSegments } from '$lib/domain/thread-segments';
import { instagramProvider } from '$lib/server/providers/instagram';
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
			'check_fleet_social',
			'read_fleet_social',
			'read_schedule_approval',
			'schedule_approved_draft'
		]);
		expect(
			list.tools.find((tool) => tool.name === 'read_schedule_approval')?.annotations
		).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
		const read = await client.callTool({
			name: 'read_schedule_approval',
			arguments: { approval: { draftId: schedule.draftId } }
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
			'check_fleet_social',
			'read_schedule_approval',
			'schedule_approved_draft'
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
		expect(list.tools.map((entry) => entry.name)).toEqual(['check_fleet_social']);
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

it('checks whole drafts by destination, with the composer’s thread and attachment rules', async () => {
	const server = buildFleetSocialOfflineMcp();
	const client = new Client({ name: 'fleet-social-draft-preflight-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const name = 'preflight_fleet_social_draft';
		const tool = (await client.listTools()).tools.find(
			(tool) => tool.name === 'check_fleet_social'
		);
		expect(tool?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
		const firstPost = 'a'.repeat(280);
		const result = await client.callTool({
			name,
			arguments: {
				body: firstPost + '\r\n---\r\n' + 'b'.repeat(21),
				platforms: ['x', 'linkedin', 'threads', 'mastodon', 'youtube'],
				overrides: {
					x: null,
					threads: Array.from({ length: 6 }, (_, i) => `https://example.test/${i}`).join(' '),
					mastodon: ''
				},
				mastodonPoll: { options: ['One'], expiresIn: 300 },
				youtubeTitle: 'A title',
				media: [
					{ mime: 'video/mp4', segmentIndex: 0 },
					{ mime: 'image/png', segmentIndex: 1 }
				]
			}
		});
		expect(result.isError).toBeFalsy();
		expect(result.structuredContent).toMatchObject({
			ok: false,
			checks: [
				{ platform: 'x', ok: true, lengths: [280, 21], max: 280, issues: [] },
				{
					platform: 'linkedin',
					ok: false,
					lengths: [303],
					issues: ['LinkedIn video posts cannot include images']
				},
				{
					platform: 'threads',
					ok: false,
					issues: ['Threads allows max 5 links per post (6 found)']
				},
				{
					platform: 'mastodon',
					ok: false,
					lengths: [0],
					issues: ['Poll needs at least 2 options']
				},
				{
					platform: 'youtube',
					ok: false,
					lengths: [303],
					issues: ['YouTube needs exactly one MP4 video']
				}
			]
		});
		expect(JSON.stringify(result)).not.toContain(firstPost);
		expect(JSON.stringify(result)).not.toContain('https://example.test');
		const valid = await client.callTool({
			name,
			arguments: {
				body: 'Short description',
				platforms: ['youtube'],
				youtubeTitle: 'A title',
				media: [{ mime: 'video/mp4' }]
			}
		});
		expect(valid.structuredContent).toMatchObject({
			ok: true,
			checks: [{ platform: 'youtube', ok: true, issues: [] }]
		});
	} finally {
		await client.close();
		await server.close();
	}
});

it('matches the Instagram Reel caption and MP4 envelope used at delivery without contacting Instagram', async () => {
	const server = buildFleetSocialOfflineMcp();
	const client = new Client({ name: 'fleet-social-reel-preflight-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const body = 'Ignored default';
		const max = 95_000_000;
		const instagram = (
			caption: string,
			media: Array<{ mime: string; sizeBytes?: number; segmentIndex?: number }>
		) =>
			client.callTool({
				name: 'preflight_fleet_social_draft',
				arguments: { body, platforms: ['instagram'], overrides: { instagram: caption }, media }
			});
		const mp4 = { mime: 'video/mp4', sizeBytes: max, segmentIndex: 1 };
		for (const { caption, media, ok } of [
			{ caption: ' ' + '😀'.repeat(1098) + '\r\n---\r\nHi ', media: [mp4], ok: true },
			{ caption: '😀'.repeat(1101), media: [mp4], ok: false },
			{ caption: '', media: [{ ...mp4, sizeBytes: 1 }], ok: true },
			{ caption: 'Reel copy', media: [{ ...mp4, sizeBytes: 0 }], ok: false },
			{ caption: 'Reel copy', media: [{ ...mp4, sizeBytes: max + 1 }], ok: false },
			{ caption: 'Reel copy', media: [{ mime: 'image/png', sizeBytes: 100 }], ok: false },
			{ caption: 'Reel copy', media: [mp4, mp4], ok: false },
			{ caption: 'Reel copy', media: [], ok: false }
		]) {
			const text = joinThreadTexts(
				resolvePublishSegments(caption, () => false).map((part) => part.text)
			);
			const issues = instagramProvider
				.validate({ text, media: media.map(({ mime, sizeBytes }) => ({ mime, size: sizeBytes })) })
				.map(({ message }) => message);
			const result = await instagram(caption, media);
			expect(result.isError).toBeFalsy();
			expect(result.structuredContent).toEqual({
				ok,
				checks: [{ platform: 'instagram', ok, lengths: [text.length], max: 2200, issues }]
			});
			expect(JSON.stringify(result)).not.toContain(body);
			expect(JSON.stringify(result)).not.toContain('Reel copy');
		}
		const incomplete = await instagram('Reel copy', [{ mime: 'video/mp4' }]);
		expect(incomplete.structuredContent).toMatchObject({
			ok: false,
			checks: [{ issues: ['Provide the MP4 byte size to check the Instagram Reels limit'] }]
		});
	} finally {
		await client.close();
		await server.close();
	}
});

it('preflights media format and byte size through the offline MCP connection', async () => {
	const server = buildFleetSocialOfflineMcp();
	const client = new Client({ name: 'fleet-social-media-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const tool = 'preflight_fleet_social_media';
	try {
		const media = (await client.listTools()).tools.find(
			({ name }) => name === 'check_fleet_social'
		);
		expect(media?.annotations).toMatchObject({
			readOnlyHint: true,
			idempotentHint: true,
			openWorldHint: false
		});
		const pngHeader = '89504e470d0a1a0a';
		const result = await client.callTool({
			name: tool,
			arguments: {
				files: [
					{ mime: 'image/jpeg', sizeBytes: 100, headerHex: pngHeader },
					{ mime: 'video/mp4', sizeBytes: 95_000_000, headerHex: '000000186674797069736f6d' },
					{ mime: 'image/webp', sizeBytes: 16_000_001 },
					{ mime: 'video/mp4', sizeBytes: 100, headerHex: pngHeader },
					{ mime: 'image/gif', sizeBytes: 100 }
				]
			}
		});
		expect(result.structuredContent).toEqual({
			ok: false,
			checks: [
				{ ok: true, basis: 'file-signature', maxBytes: 16_000_000, mime: 'image/png' },
				{ ok: true, basis: 'file-signature', maxBytes: 95_000_000, mime: 'video/mp4' },
				{
					ok: false,
					basis: 'declared-type',
					maxBytes: 16_000_000,
					message: 'File too large (max 16MB)'
				},
				{
					ok: false,
					basis: 'file-signature',
					maxBytes: 95_000_000,
					message: 'File does not look like an MP4 video'
				},
				{ ok: true, basis: 'declared-type', maxBytes: 16_000_000, mime: 'image/gif' }
			]
		});
		expect(JSON.stringify(result)).not.toContain(pngHeader);
		const inconsistent = await client.callTool({
			name: tool,
			arguments: { files: [{ mime: 'image/png', sizeBytes: 1, headerHex: pngHeader }] }
		});
		expect(inconsistent.isError).toBe(true);
		const invalidPathInput = await client.callTool({
			name: tool,
			arguments: { files: [{ mime: 'image/png', sizeBytes: 100, filePath: '/tmp/sample.png' }] }
		});
		expect(invalidPathInput.isError).toBe(true);
	} finally {
		await client.close();
		await server.close();
	}
});

it('keeps offline checks local, accepts cached names and rejects ambiguous choices', async () => {
	const server = buildFleetSocialOfflineMcp();
	const client = new Client({ name: 'fleet-social-discovery-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const [tool] = (await client.listTools()).tools;
		expect(tool.inputSchema).toMatchObject({
			minProperties: 1,
			maxProperties: 1,
			additionalProperties: false
		});
		expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(['copy', 'media', 'draft']);
		const copy = { text: 'Short example' };
		const old = await client.callTool({ name: 'validate_fleet_social_copy', arguments: copy });
		expect(old.isError).toBeFalsy();
		expect(await client.callTool({ name: tool.name, arguments: { copy } })).toEqual(old);
		for (const args of [
			{},
			{ copy, media: {} },
			{ copy: null },
			{ constructor: {} },
			{ schedule_approved_draft: {} }
		]) {
			await expect(client.callTool({ name: tool.name, arguments: args })).rejects.toMatchObject({
				code: -32602
			});
		}
		expect(
			await client.callTool({
				name: 'read_schedule_approval',
				arguments: { approval: { draftId: 'draft' } }
			})
		).toMatchObject({ isError: true });
	} finally {
		await client.close();
		await server.close();
	}
});
