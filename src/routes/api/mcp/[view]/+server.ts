import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listConnections } from '$lib/server/connection-list';
import { fail, handleError } from '$lib/server/http';
import { loadInsights } from '$lib/server/insights-report';
import { loadDraftSummaries, loadQueueList, parseListLimit } from '$lib/server/post-list';
import { requireUser } from '$lib/server/require';

const maxListLimit = 25;

function result(data: unknown) {
	return json(data, { headers: { 'Cache-Control': 'private, no-store' } });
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
