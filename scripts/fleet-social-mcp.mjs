import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { registerFleetSocialWorkspaceReads } from './fleet-social-mcp-reads.mjs';
import { preflightComposerDraft } from '../src/lib/domain/composer-preflight.js';
import { validateCopyAcrossPlatforms } from '../src/lib/domain/validation/text.js';
import {
	MAX_IMAGE_BYTES,
	MAX_VIDEO_BYTES,
	validateImageUpload,
	validateVideoUpload
} from '../src/lib/domain/media-validation.js';

const mediaFile = z
	.strictObject({
		mime: z.string().trim().max(128),
		sizeBytes: z.number().int().nonnegative(),
		headerHex: z
			.string()
			.regex(/^(?:[\da-f]{2}){1,12}$/i)
			.optional()
	})
	.refine(({ sizeBytes, headerHex }) => !headerHex || headerHex.length / 2 <= sizeBytes, {
		message: 'The file header cannot be longer than the file.',
		path: ['headerHex']
	});
const composerPlatform = z.enum([
	'bluesky',
	'mastodon',
	'linkedin',
	'threads',
	'youtube',
	'x',
	'instagram'
]);
const draftBody = z.string().max(20_000);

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

/**
 * @param {string} instructions
 */
function createFleetSocialServer(instructions) {
	const server = new McpServer({ name: 'fleet-social', version: '0.2.0' }, { instructions });
	server.registerTool(
		'validate_fleet_social_copy',
		{
			title: 'Check Fleet Social copy limits',
			description:
				'Validate supplied text for one post or thread segment using Fleet Social’s Bluesky, Mastodon, LinkedIn, Threads and X character rules. Runs locally without an account, content upload, draft changes or scheduling.',
			inputSchema: {
				text: z.string().min(1).max(20_000),
				mastodonMaxCharacters: z.number().int().min(1).max(20_000).optional()
			},
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
		},
		({ text, mastodonMaxCharacters }) => {
			const result = validateCopyAcrossPlatforms(text, mastodonMaxCharacters);
			return { ...message(JSON.stringify(result)), structuredContent: result };
		}
	);
	server.registerTool(
		'preflight_fleet_social_media',
		{
			title: 'Check Fleet Social media before upload',
			description:
				'Check each attachment against Fleet Social’s image and MP4 upload format and size rules. Supply the byte size, MIME type, and optionally up to 12 leading bytes as hex for signature checks. Preflight uses the supplied fields locally. Fleet Social checks instance settings and destination publishing requirements.',
			inputSchema: { files: z.array(mediaFile).min(1).max(32) },
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
		},
		({ files }) => {
			const checks = files.map(({ mime, sizeBytes, headerHex }) => {
				const isVideo = mime.toLowerCase().startsWith('video/');
				const validate = isVideo ? validateVideoUpload : validateImageUpload;
				const result = validate({
					mime,
					size: sizeBytes,
					bytes: headerHex === undefined ? undefined : Buffer.from(headerHex, 'hex')
				});
				return {
					basis: headerHex === undefined ? 'declared-type' : 'file-signature',
					maxBytes: isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES,
					...result
				};
			});
			const result = { ok: checks.every(({ ok }) => ok), checks };
			return { ...message(JSON.stringify(result)), structuredContent: result };
		}
	);
	server.registerTool(
		'preflight_fleet_social_draft',
		{
			title: 'Check a Fleet Social draft by destination',
			description:
				'Check a whole draft against Fleet Social’s Bluesky, Mastodon, LinkedIn, Threads, YouTube, X and Instagram Reels composer rules. Separate thread posts with a line containing ---. Supply selected platforms, optional platform copy, Mastodon instance limit and poll, YouTube title, and attachment MIME and zero-based segment indices. For an Instagram Reel include the MP4 sizeBytes. Returns counts and issues locally without saving, uploading, approving or scheduling.',
			inputSchema: {
				body: draftBody,
				platforms: z
					.array(composerPlatform)
					.min(1)
					.max(composerPlatform.options.length)
					.refine(
						(platforms) => new Set(platforms).size === platforms.length,
						'Pass each platform once'
					),
				overrides: z.partialRecord(composerPlatform, draftBody.nullable()).optional(),
				media: z
					.array(
						z.strictObject({
							mime: z.string().min(1).max(128),
							segmentIndex: z.number().int().nonnegative().optional(),
							sizeBytes: z.number().int().nonnegative().optional()
						})
					)
					.max(32)
					.optional(),
				youtubeTitle: z.string().max(500).optional(),
				mastodonMaxCharacters: z.number().int().min(1).max(20_000).optional(),
				mastodonPoll: z
					.strictObject({
						options: z.array(z.string().max(500)).max(20),
						expiresIn: z.number(),
						multiple: z.boolean().optional(),
						hideTotals: z.boolean().optional()
					})
					.optional()
			},
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
		},
		(input) => {
			const result = preflightComposerDraft(input);
			return { ...message(JSON.stringify(result)), structuredContent: result };
		}
	);
	return server;
}

export function buildFleetSocialOfflineMcp() {
	return createFleetSocialServer(
		'Check post copy, attachments and complete drafts locally. Workspace reads and scheduling require a configured Fleet Social connection.'
	);
}

/** @param {{baseUrl: string, token?: string, readToken?: string, accessClientId?: string, accessClientSecret?: string, fetchImpl?: typeof fetch}} options */
export function buildFleetSocialMcp({
	baseUrl,
	token,
	readToken,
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
	if (token && !/^(?:cog|sched)_[a-fA-F0-9]{64}$/.test(token)) {
		throw new Error('Set FLEET_SOCIAL_MCP_SCHEDULE_KEY to an approved-scheduling key or token.');
	}
	if (readToken && !/^cog_[a-fA-F0-9]{64}$/.test(readToken)) {
		throw new Error('Set FLEET_SOCIAL_MCP_READ_KEY to a read-only API key.');
	}
	if (!token && !readToken) {
		throw new Error('Configure a Fleet Social scheduling key, a read-only API key, or both.');
	}
	if (token && token === readToken) {
		throw new Error('Use separate Fleet Social credentials for scheduling and workspace reads.');
	}
	if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
		throw new Error('Configure both Cloudflare Access service-token values or neither.');
	}

	const server = createFleetSocialServer(
		token
			? 'Use get_draft_approval before scheduling. The owner approves the saved copy, media and exact destinations in Fleet Social. Use get_approved_schedule_receipt to read schedule status for that same current approval revision.'
			: 'Read Fleet Social draft summaries, deliveries, insights and connected accounts for the account that granted read access.'
	);

	/**
	 * @template Result
	 * @param {string} path
	 * @param {import('zod').ZodType<Result>} schema
	 * @param {Record<string, unknown>} [input]
	 * @param {string} [credential]
	 */
	async function call(path, schema, input, credential = token) {
		const isWorkspaceRead = credential === readToken;
		let response;
		try {
			response = await fetchImpl(new URL(path, base), {
				method: input ? 'POST' : 'GET',
				headers: {
					Authorization: 'Bearer ' + credential,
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
				isWorkspaceRead
					? 'Fleet Social workspace reads are unavailable.'
					: 'Fleet Social was unavailable. Check delivery state before retrying a schedule.',
				true
			);
		}
		if (!response.ok) {
			return message(
				isWorkspaceRead
					? response.status === 401 || response.status === 403
						? 'Fleet Social workspace reads require a valid read-only API key.'
						: 'Fleet Social could not read that workspace view.'
					: (errors[response.status] ?? 'Fleet Social could not complete the request.'),
				true
			);
		}
		const result = schema.safeParse(await response.json().catch(() => null));
		if (!result.success) {
			return message(
				isWorkspaceRead
					? 'Fleet Social returned an unexpected workspace response.'
					: 'Fleet Social returned an unexpected response. Check the draft before retrying.',
				true
			);
		}
		return result.data;
	}

	if (readToken) {
		registerFleetSocialWorkspaceReads(server, async (path, schema) => {
			const data = await call(path, schema, undefined, readToken);
			if ('isError' in data && Array.isArray(data.content)) {
				return /** @type {import('@modelcontextprotocol/sdk/types.js').CallToolResult} */ (data);
			}
			return { ...message(JSON.stringify(data)), structuredContent: data };
		});
	}
	if (!token) return server;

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
		const server =
			process.argv[2] === '--offline'
				? buildFleetSocialOfflineMcp()
				: buildFleetSocialMcp({
						baseUrl: process.env.FLEET_SOCIAL_BASE_URL ?? '',
						token: process.env.FLEET_SOCIAL_MCP_SCHEDULE_KEY,
						readToken: process.env.FLEET_SOCIAL_MCP_READ_KEY,
						accessClientId: process.env.FLEET_SOCIAL_ACCESS_CLIENT_ID,
						accessClientSecret: process.env.FLEET_SOCIAL_ACCESS_CLIENT_SECRET
					});
		await server.connect(new StdioServerTransport());
	} catch {
		console.error(
			'Provide the HTTPS Fleet Social origin and a scheduling key or read-only API key, or pass --offline for local draft checks.'
		);
		process.exitCode = 1;
	}
}
