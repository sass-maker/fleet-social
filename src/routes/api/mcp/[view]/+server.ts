import { json } from '@sveltejs/kit';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { isPlatformId, PLATFORM_IDS } from '$lib/domain/platforms';
import { parseThreadSegments } from '$lib/domain/validation/draft-fields';
import { listConnections } from '$lib/server/connection-list';
import { parseJson } from '$lib/server/db/client';
import { drafts, draftVariants } from '$lib/server/db/schema';
import { fail, handleError } from '$lib/server/http';
import { loadInsights } from '$lib/server/insights-report';
import { loadDraftSummaries, loadQueueList, parseListLimit } from '$lib/server/post-list';
import { requireUser } from '$lib/server/require';

const maxListLimit = 25;

function result(data: unknown, status = 200) {
	return json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export const GET: RequestHandler = async ({ locals, params, url }) => {
	try {
		const user = requireUser(locals.user);
		if (
			locals.authMethod !== 'bearer' ||
			locals.apiKeyScopes?.length !== 1 ||
			locals.apiKeyScopes[0] !== 'read'
		) {
			return fail('An API key with only read scope is required', 403);
		}

		const limit = parseListLimit(url.searchParams.get('limit'), 10, maxListLimit);
		switch (params.view) {
			case 'drafts': {
				const { drafts, hasMore } = await loadDraftSummaries(locals.db, user.id, limit);
				return result({
					drafts: drafts.map(({ id, title, projectId, status, approvedAt, updatedAt }) => ({
						id,
						title,
						projectId,
						status,
						approvedAt,
						updatedAt
					})),
					hasMore
				});
			}
			case 'draft': {
				const draftId = url.searchParams.get('draftId');
				const platform = url.searchParams.get('platform');
				if (!draftId || !/^[a-zA-Z0-9_-]{1,128}$/.test(draftId)) {
					return result({ error: 'An exact draft ID is required' }, 400);
				}
				if (platform !== null && !isPlatformId(platform)) {
					return result({ error: 'Unknown platform' }, 400);
				}
				// Read the base copy and the requested override in one owner-scoped
				// statement. Do not load other variant bodies or unrelated records.
				const rows = await locals.db
					.select({
						id: drafts.id,
						title: drafts.title,
						projectId: drafts.projectId,
						baseBody: drafts.baseBody,
						status: drafts.status,
						updatedAt: drafts.updatedAt,
						platform: draftVariants.platform,
						body: sql<
							string | null
						>`case when ${draftVariants.platform} = ${platform} then ${draftVariants.body} end`,
						options: sql<
							string | null
						>`case when ${draftVariants.platform} = ${platform} then ${draftVariants.optionsJson} end`
					})
					.from(drafts)
					.leftJoin(
						draftVariants,
						and(eq(drafts.id, draftVariants.draftId), inArray(draftVariants.platform, PLATFORM_IDS))
					)
					.where(and(eq(drafts.id, draftId), eq(drafts.userId, user.id)));
				const found = rows[0];
				if (!found) return result({ error: 'Not found' }, 404);
				const { id, title, projectId, baseBody, status, updatedAt } = found;
				const selected = platform === null ? null : rows.find((row) => row.platform === platform);
				const options = parseJson<{ threadSegments?: unknown; spoilerText?: unknown } | null>(
					selected?.options,
					null
				);
				const thread = parseThreadSegments(options?.threadSegments ?? []);
				return result({
					draft: { id, title, projectId, baseBody, status, updatedAt },
					variantPlatforms: PLATFORM_IDS.filter((id) => rows.some((row) => row.platform === id)),
					variant: selected
						? {
								platform,
								body: selected.body,
								threadSegments: thread.ok ? thread.value : null,
								contentWarning:
									platform === 'mastodon' && typeof options?.spoilerText === 'string'
										? options.spoilerText
										: null
							}
						: null
				});
			}
			case 'queue': {
				const { targets, hasMore } = await loadQueueList(locals.db, user.id, limit);
				return result({
					targets: targets.map(({ id, status, scheduledFor, updatedAt, draft, connection }) => ({
						id,
						status,
						scheduledFor,
						updatedAt,
						draftId: draft.id,
						title: draft.title,
						projectId: draft.projectId,
						connectionId: connection.id,
						platform: connection.platform
					})),
					hasMore
				});
			}
			case 'insights': {
				const { range, totals, previous, series, failures } = await loadInsights(
					locals.db,
					user.id,
					url.searchParams.get('days'),
					user.timezone
				);
				return result({ range, totals, previous, series, failures });
			}
			case 'connections': {
				const { connections } = await listConnections(locals.db, locals.env, user.id);
				return result({
					connections: connections.map(({ id, platform, displayName, handle, status }) => ({
						id,
						platform,
						displayName,
						handle,
						status
					}))
				});
			}
			default:
				return fail('Unknown MCP view', 404);
		}
	} catch (err) {
		return handleError(err);
	}
};
