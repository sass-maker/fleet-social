import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { buildFleetSocialMcp } from '../scripts/fleet-social-mcp.mjs';
import { createTestDb } from '$lib/server/db/test';
import { newId } from '$lib/server/db/client';
import { drafts, users } from '$lib/server/db/schema';
import { POST as createDraft } from '../src/routes/api/drafts/+server';

const TOOL = 'create_fleet_social_draft';
const origin = 'https://social.invalid';
const key = 'cog_' + 'b'.repeat(64);
const intake = {
	projectId: 'codevetter',
	sourceRef: 'release:1.16.15',
	baseBody: 'A synthetic private draft',
	title: 'Release'
};

it('creates one reviewable draft through the real route and preserves it on repeat submission', async () => {
	const { db, close } = await createTestDb();
	const user = {
		id: newId(),
		email: 'intake@localhost',
		timezone: 'UTC',
		totpEnabled: true,
		mfaVerified: true
	};
	let scopes = ['intake'];
	const fetchImpl = vi.fn<typeof fetch>(async (input, options) => {
		expect(String(input)).toBe(origin + '/api/drafts');
		expect(options).toMatchObject({
			method: 'POST',
			redirect: 'error',
			headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }
		});
		const request = new Request(String(input), options);
		return await createDraft({
			request,
			locals: { db, user, apiKeyScopes: scopes }
		} as Parameters<typeof createDraft>[0]);
	});

	const server = buildFleetSocialMcp({ baseUrl: origin, intakeToken: key, fetchImpl });
	const client = new Client({ name: 'fleet-social-intake-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	try {
		const now = new Date();
		await db
			.insert(users)
			.values({ ...user, passwordHash: 'fixture', createdAt: now, updatedAt: now });
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name)).toEqual([
			'validate_fleet_social_copy',
			'preflight_fleet_social_media',
			'preflight_fleet_social_draft',
			TOOL
		]);
		expect(tools.find((tool) => tool.name === TOOL)?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true
		});
		const first = await client.callTool({ name: TOOL, arguments: intake });
		const [row] = await db.select().from(drafts);
		const identity = { draftId: row.id, projectId: intake.projectId, sourceRef: intake.sourceRef };
		expect(first.structuredContent).toEqual({ ...identity, existing: false });
		const replay = await client.callTool({
			name: TOOL,
			arguments: { ...intake, title: 'Changed', baseBody: 'Changed' }
		});
		expect(replay.structuredContent).toEqual({ ...identity, existing: true });
		expect(JSON.stringify(first)).not.toContain(intake.baseBody);
		expect(JSON.stringify(first)).not.toContain(user.id);
		expect(await db.select().from(drafts)).toEqual([
			expect.objectContaining({
				id: row.id,
				title: intake.title,
				baseBody: intake.baseBody,
				approvedAt: null,
				selectedConnectionIds: '[]',
				status: 'draft'
			})
		]);
		const invalid = await client.callTool({
			name: TOOL,
			arguments: { ...intake, selectedConnectionIds: ['destination'] }
		});
		expect(invalid.isError).toBe(true);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		scopes = ['read'];
		const denied = await client.callTool({
			name: TOOL,
			arguments: { ...intake, sourceRef: 'other:source' }
		});
		expect(denied).toMatchObject({ isError: true });
		expect(await db.select().from(drafts)).toHaveLength(1);
	} finally {
		await client.close();
		await server.close();
		close();
	}
});

it('rejects unexpected receipt identity and combining read and intake credentials', async () => {
	expect(() =>
		buildFleetSocialMcp({ baseUrl: origin, readToken: key, intakeToken: 'cog_' + 'c'.repeat(64) })
	).toThrow('one active personal API key');
	expect(() => buildFleetSocialMcp({ baseUrl: origin, readToken: key, intakeToken: key })).toThrow(
		'one active personal API key'
	);
	expect(() => buildFleetSocialMcp({ baseUrl: origin, token: key, intakeToken: key })).toThrow(
		'separate Fleet Social credential'
	);

	const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
		Response.json({
			draft: {
				id: 'draft-id',
				projectId: intake.projectId,
				sourceRef: 'unexpected:source',
				baseBody: 'private response body'
			}
		})
	);
	const server = buildFleetSocialMcp({
		baseUrl: origin,
		intakeToken: key,
		token: 'sched_' + 'e'.repeat(64),
		fetchImpl
	});
	const client = new Client({ name: 'fleet-social-invalid-intake-test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	try {
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(['get_draft_approval', TOOL])
		);
		expect(tools.some((tool) => tool.name === 'list_fleet_social_drafts')).toBe(false);
		const result = await client.callTool({ name: TOOL, arguments: intake });
		expect(result).toMatchObject({ isError: true });
		expect(JSON.stringify(result)).not.toContain('private response body');
		expect(JSON.stringify(result)).not.toContain('unexpected:source');
	} finally {
		await client.close();
		await server.close();
	}
});
