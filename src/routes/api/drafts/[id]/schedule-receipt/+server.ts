import { and, eq, inArray } from 'drizzle-orm';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requiresScheduleApproval } from '$lib/domain/api-scopes';
import { first } from '$lib/server/db/client';
import { approvalSnapshot, identityBoundRevision } from '$lib/server/draft-approval';
import { drafts, publishTargets } from '$lib/server/db/schema';
import { fail, handleError } from '$lib/server/http';
import { requireUser } from '$lib/server/require';

const revisionPattern = /^[a-f0-9]{64}$/;
const publicStatuses = new Set([
	'pending',
	'scheduled',
	'publishing',
	'published',
	'failed',
	'cancelled',
	'uncertain'
]);

function privateResponse(response: Response): Response {
	response.headers.set('Cache-Control', 'private, no-store');
	return response;
}

export const GET: RequestHandler = async ({ params, locals, request, url }) => {
	try {
		if (request.method !== 'GET') return privateResponse(fail('Method not allowed', 405));
		const user = requireUser(locals.user);
		if (!requiresScheduleApproval(locals.apiKeyScopes)) {
			return privateResponse(fail('A schedule-only API key is required', 403));
		}
		const entries = [...url.searchParams.entries()];
		const entry = entries[0];
		if (
			entries.length !== 1 ||
			!entry ||
			entry[0] !== 'approvalRevision' ||
			!revisionPattern.test(entry[1])
		) {
			return privateResponse(fail('Provide only the approved revision', 400));
		}
		const approvalRevision = entry[1];
		const owned = await first(
			locals.db
				.select({ id: drafts.id })
				.from(drafts)
				.where(and(eq(drafts.id, params.id), eq(drafts.userId, user.id)))
		);
		if (!owned) return privateResponse(fail('Not found', 404));
		const snapshot = await approvalSnapshot(locals.db, params.id);
		if (
			!snapshot ||
			snapshot.destinationRows.length !== snapshot.destinations.length ||
			snapshot.destinationRows.some((row) => row.userId !== user.id) ||
			identityBoundRevision(snapshot) !== approvalRevision
		) {
			return privateResponse(
				fail('The approved revision changed. Review the draft in Fleet Social.', 409)
			);
		}

		const rows = await locals.db
			.select({
				connectionId: publishTargets.connectionId,
				approvalRevision: publishTargets.approvalRevision,
				status: publishTargets.status,
				scheduledFor: publishTargets.scheduledFor
			})
			.from(publishTargets)
			.where(
				and(
					eq(publishTargets.draftId, params.id),
					inArray(publishTargets.connectionId, snapshot.destinations)
				)
			);
		if (
			rows.length !== 0 &&
			(rows.length !== snapshot.destinations.length ||
				rows.some((row) => row.approvalRevision !== approvalRevision))
		) {
			return privateResponse(fail('Schedule history needs reconciliation in Fleet Social.', 409));
		}
		const currentSnapshot = await approvalSnapshot(locals.db, params.id);
		if (
			!currentSnapshot ||
			currentSnapshot.approvalVersion !== snapshot.approvalVersion ||
			identityBoundRevision(currentSnapshot) !== approvalRevision
		) {
			return privateResponse(
				fail('The approved revision changed. Review the draft in Fleet Social.', 409)
			);
		}

		const byConnection = new Map(rows.map((row) => [row.connectionId, row]));
		return privateResponse(
			json(
				{
					receipt: {
						approvalRevision,
						targets: snapshot.destinations.map((connectionId) => {
							const row = byConnection.get(connectionId);
							const scheduledFor = row?.scheduledFor?.getTime();
							return {
								connectionId,
								status: row
									? publicStatuses.has(row.status)
										? row.status
										: 'unknown'
									: 'not_scheduled',
								scheduledFor:
									row && scheduledFor !== undefined && Number.isFinite(scheduledFor)
										? new Date(scheduledFor).toISOString()
										: null
							};
						})
					}
				}
			)
		);
	} catch (err) {
		return privateResponse(handleError(err));
	}
};
