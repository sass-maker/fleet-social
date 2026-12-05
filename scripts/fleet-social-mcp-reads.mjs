import { z } from 'zod';

const id = z.string().min(1);
const text = z.string().nullable();
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
const windowDays = z.union([z.literal(7), z.literal(30), z.literal(90)]);
const limit = z.number().int().min(1).max(25).default(10);
const identity = { id, platform: z.string(), status: z.string() };
const counts = { published: count, failed: count };
const performance = { ...counts, rate: z.number().min(0).max(100).nullable() };
const bucket = z.object({ ...counts, label: z.string() });

const drafts = z.object({
	drafts: z
		.array(
			z.object({
				id,
				title: text,
				projectId: text,
				status: z.string(),
				approvedAt: timestamp.nullable(),
				updatedAt: timestamp
			})
		)
		.max(25),
	hasMore: z.boolean()
});
const draftDetail = z.object({
	draft: z.object({
		id,
		title: text,
		projectId: text,
		baseBody: z.string(),
		status: z.string(),
		updatedAt: timestamp
	}),
	variantPlatforms: z.array(z.string()),
	variant: z
		.object({
			platform: z.string(),
			body: text,
			threadSegments: z.array(z.string()).max(100).nullable(),
			contentWarning: text
		})
		.nullable()
});
const queue = z.object({
	targets: z
		.array(
			z.object({
				...identity,
				scheduledFor: timestamp.nullable(),
				updatedAt: timestamp,
				draftId: id,
				title: text,
				projectId: text,
				connectionId: id
			})
		)
		.max(25),
	hasMore: z.boolean()
});
const insights = z.object({
	range: z.object({
		days: windowDays,
		spanDays: count,
		bucket: z.enum(['day', 'week']),
		buckets: count
	}),
	totals: z.object({ ...performance, scheduled: count, nextScheduledAt: count.nullable() }),
	previous: z.object(performance),
	series: z.object({ current: z.array(bucket).max(30), previous: z.array(bucket).max(30) }),
	failures: z.array(z.object({ label: z.string(), count })).max(4)
});
const connections = z.object({
	connections: z.array(z.object({ ...identity, displayName: text, handle: text }))
});

const annotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {(path: string, schema: import('zod').ZodType<Record<string, unknown>>) => Promise<import('@modelcontextprotocol/sdk/types.js').CallToolResult>} read
 */
export function registerFleetSocialWorkspaceReads(server, read) {
	server.registerTool(
		'list_fleet_social_drafts',
		{
			title: 'List Fleet Social draft summaries',
			description:
				'Read recent draft titles, project attribution, approval dates, and draft status.',
			inputSchema: { limit },
			outputSchema: drafts,
			annotations
		},
		({ limit }) => read('/api/mcp/drafts?limit=' + limit, drafts)
	);

	server.registerTool(
		'get_fleet_social_draft',
		{
			title: 'Open exact Fleet Social draft copy',
			description:
				'Read one draft’s base copy and discover platforms with a saved variant. Request one platform to read its body override and thread copy. This does not expose a publication approval, attachment, or publish action.',
			inputSchema: {
				draftId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
				platform: z
					.enum(['bluesky', 'instagram', 'linkedin', 'mastodon', 'threads', 'x', 'youtube'])
					.optional()
			},
			outputSchema: draftDetail,
			annotations
		},
		({ draftId, platform }) => {
			const query = new URLSearchParams({ draftId });
			if (platform) query.set('platform', platform);
			return read(
				'/api/mcp/draft?' + query,
				draftDetail.refine(
					({ draft, variant }) =>
						draft.id === draftId && (!variant || variant.platform === platform)
				)
			);
		}
	);

	server.registerTool(
		'list_fleet_social_delivery_queue',
		{
			title: 'List Fleet Social deliveries',
			description:
				'Read destination and draft IDs, platform, scheduled time, and delivery state for recent and queued deliveries.',
			inputSchema: { limit },
			outputSchema: queue,
			annotations
		},
		({ limit }) => read('/api/mcp/queue?limit=' + limit, queue)
	);

	server.registerTool(
		'get_fleet_social_delivery_insights',
		{
			title: 'Read Fleet Social delivery insights',
			description:
				'Read aggregate delivery counts, trends, and categorized failures for the selected period.',
			inputSchema: { days: windowDays.default(30) },
			outputSchema: insights,
			annotations
		},
		({ days }) => read('/api/mcp/insights?days=' + days, insights)
	);

	server.registerTool(
		'list_fleet_social_connections',
		{
			title: 'List connected Fleet Social accounts',
			description: 'Read connected account IDs, handles, platform, and connection status.',
			inputSchema: {},
			outputSchema: connections,
			annotations
		},
		() => read('/api/mcp/connections', connections)
	);
}
