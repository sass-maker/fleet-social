import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const entityId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const approvedDestinationIds = z
	.array(entityId)
	.min(1)
	.max(50)
	.refine((ids) => new Set(ids).size === ids.length, 'Pass each destination once');
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const dateTime = z.iso.datetime({ offset: true });
const approvalResult = z.object({
	reason: z.string().optional(),
	approval: z.union([
		z.object({ revision, approvedAt: dateTime, destinationIds: approvedDestinationIds }),
		z.object({ revision: z.null(), approvedAt: z.null(), destinationIds: z.tuple([]) })
	])
});
const scheduleResult = z.object({
	scheduledFor: dateTime,
	targets: z
		.array(z.object({ id: entityId, connectionId: entityId }))
		.min(1)
		.max(10)
});
const scheduleReceiptResult = z.object({
	receipt: z.object({
		approvalRevision: revision,
		targets: z
			.array(
				z.object({
					connectionId: entityId,
					status: z.enum([
						'not_scheduled',
						'pending',
						'scheduled',
						'publishing',
						'published',
						'failed',
						'cancelled',
						'uncertain',
						'unknown'
					]),
					scheduledFor: z.union([dateTime, z.null()])
				})
			)
			.max(50)
			.refine(
				(targets) => new Set(targets.map((target) => target.connectionId)).size === targets.length,
				'Expected each approved destination once'
			)
	})
});

/** @type {Record<number, string>} */
const errors = {
	400: 'Fleet Social rejected the destination, revision or schedule time.',
	401: 'Fleet Social did not accept the configured scheduling key.',
	403: 'Fleet Social denied this operation for the configured scheduling key.',
	404: 'Fleet Social could not find that draft.',
	409: 'The draft approval or delivery state changed. Check the draft in Fleet Social.'
};

/** @param {string} text */
function message(text, isError = false) {
	return { content: [{ type: /** @type {const} */ ('text'), text }], isError };
}

/** @param {{baseUrl: string, token?: string, accessClientId?: string, accessClientSecret?: string, fetchImpl?: typeof fetch}} options */
export function buildFleetSocialMcp({
	baseUrl,
	token,
	accessClientId,
	accessClientSecret,
	fetchImpl = fetch
}) {
	const base = new URL(baseUrl);
	if (
		base.protocol !== 'https:' ||
		base.username ||
		base.password ||
		base.href !== base.origin + '/'
	) {
		throw new Error('Set FLEET_SOCIAL_BASE_URL to the HTTPS origin of your Fleet Social instance.');
	}
	if (!/^(?:cog|sched)_[a-fA-F0-9]{64}$/.test(token ?? '')) {
		throw new Error('Set FLEET_SOCIAL_MCP_SCHEDULE_KEY to an approved-scheduling key or token.');
	}
	if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
		throw new Error('Configure both Cloudflare Access service-token values or neither.');
	}

	const server = new McpServer(
		{ name: 'fleet-social', version: '0.1.0' },
		{
			instructions:
				'Use get_draft_approval before scheduling. The owner approves the saved copy, media and exact destinations in Fleet Social. Use get_approved_schedule_receipt to read schedule status for that same current approval revision.'
		}
	);

	/**
	 * @template Result
	 * @param {string} path
	 * @param {import('zod').ZodType<Result>} schema
	 * @param {Record<string, unknown>} [input]
	 */
	async function call(path, schema, input) {
		let response;
		try {
			response = await fetchImpl(new URL(path, base), {
				method: input ? 'POST' : 'GET',
				headers: {
					Authorization: 'Bearer ' + token,
					Accept: 'application/json',
					...(accessClientId && accessClientSecret
						? {
								'CF-Access-Client-Id': accessClientId,
								'CF-Access-Client-Secret': accessClientSecret
							}
						: {}),
					...(input ? { 'Content-Type': 'application/json' } : {})
				},
				...(input ? { body: JSON.stringify(input) } : {}),
				redirect: 'error',
				signal: AbortSignal.timeout(8000)
			});
		} catch {
			return message(
				'Fleet Social was unavailable. Check delivery state before retrying a schedule.',
				true
			);
		}
		if (!response.ok) {
			return message(
				errors[response.status] ?? 'Fleet Social could not complete the request.',
				true
			);
		}
		const result = schema.safeParse(await response.json().catch(() => null));
		if (!result.success) {
			return message(
				'Fleet Social returned an unexpected response. Check the draft before retrying.',
				true
			);
		}
		return result.data;
	}

	server.registerTool(
		'get_draft_approval',
		{
			title: 'Read draft approval',
			description:
				'Read the current approval revision and exact destination IDs for one saved draft.',
			inputSchema: { draftId: entityId },
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
		},
		async ({ draftId }) => {
			const result = await call('/api/drafts/' + draftId + '?view=approval', approvalResult);
			if ('isError' in result) return result;
			return {
				...message(
					result.approval.revision
						? 'Draft approval available.'
						: result.reason === 'destinations_require_verification'
							? 'Reconnect and verify every destination in Fleet Social before scheduling.'
							: result.reason === 'legacy_approval_requires_review'
								? 'Review and reapprove this legacy draft in Fleet Social before scheduling.'
								: 'The draft needs approval in Fleet Social.'
				),
				structuredContent: result
			};
		}
	);

	server.registerTool(
		'schedule_approved_draft',
		{
			title: 'Schedule an approved draft',
			description:
				'Queue the saved revision at the requested time for the exact destinations from its approval. Ask for the intended delivery time before scheduling.',
			inputSchema: {
				draftId: entityId,
				approvalRevision: revision,
				connectionIds: approvedDestinationIds,
				runAt: dateTime
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: true
			}
		},
		async ({ draftId, ...schedule }) => {
			if (schedule.connectionIds.length > 10) {
				return message(
					'Approval can cover up to 50 destinations, but one schedule supports at most 10. Reduce the saved selection and approve it again before scheduling.',
					true
				);
			}
			const result = await call('/api/drafts/' + draftId + '/schedule', scheduleResult, schedule);
			if ('isError' in result) return result;
			const expected = new Set(schedule.connectionIds);
			if (
				result.targets.length !== expected.size ||
				result.targets.some((target) => !expected.delete(target.connectionId))
			) {
				return message(
					'Fleet Social returned unexpected destinations. Check the schedule before retrying.',
					true
				);
			}
			return { ...message('Fleet Social queued the approved draft.'), structuredContent: result };
		}
	);

	server.registerTool(
		'get_approved_schedule_receipt',
		{
			title: 'Read approved schedule status',
			description:
				'Read status and scheduled time for the exact destinations in one current identity-verified approval. This does not expose draft content or provider errors.',
			inputSchema: { draftId: entityId, approvalRevision: revision },
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
		},
		async ({ draftId, approvalRevision }) => {
			const path =
				'/api/drafts/' +
				draftId +
				'/schedule-receipt?approvalRevision=' +
				encodeURIComponent(approvalRevision);
			const result = await call(path, scheduleReceiptResult);
			if ('isError' in result) return result;
			if (result.receipt.approvalRevision !== approvalRevision) {
				return message(
					'Fleet Social returned a receipt for a different approval. Check the draft before relying on its status.',
					true
				);
			}
			return {
				...message('Schedule status is current for this approved revision.'),
				structuredContent: result.receipt
			};
		}
	);
	return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const server = buildFleetSocialMcp({
			baseUrl: process.env.FLEET_SOCIAL_BASE_URL ?? '',
			token: process.env.FLEET_SOCIAL_MCP_SCHEDULE_KEY,
			accessClientId: process.env.FLEET_SOCIAL_ACCESS_CLIENT_ID,
			accessClientSecret: process.env.FLEET_SOCIAL_ACCESS_CLIENT_SECRET
		});
		await server.connect(new StdioServerTransport());
	} catch {
		console.error(
			'Provide the HTTPS Fleet Social origin and approved-scheduling key in the MCP environment.'
		);
		process.exitCode = 1;
	}
}
