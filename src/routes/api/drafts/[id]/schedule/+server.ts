import { and, eq, inArray } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { first } from '$lib/server/db/client';
import {
	approvalSnapshot,
	approvalSnapshotProblem,
	allowsLegacyManualResume,
	approvedRevision,
	identityBoundRevision
} from '$lib/server/draft-approval';
import { connections, drafts } from '$lib/server/db/schema';
import { fail, handleError, ok } from '$lib/server/http';
import {
	classifyConnections,
	ensureTargets,
	scheduleApprovedTargetsAtomically
} from '$lib/server/publish-plan';
import { refreshDraftStatus } from '$lib/server/publish';
import { requireAnyScope, requireUser } from '$lib/server/require';
import {
	connectionIdsOverflow,
	normalizeConnectionIds,
	runAtError
} from '$lib/domain/request-limits';

export const POST: RequestHandler = async ({ params, request, locals }) => {
	try {
		const user = requireUser(locals.user);
		requireAnyScope(locals, ['write', 'schedule']);
		const scheduleOnly = Boolean(
			locals.apiKeyScopes?.includes('schedule') && !locals.apiKeyScopes.includes('write')
		);
		const draft = await first(
			locals.db
				.select()
				.from(drafts)
				.where(and(eq(drafts.id, params.id), eq(drafts.userId, user.id)))
		);
		if (!draft) return fail('Not found', 404);
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object') return fail('Invalid JSON body', 400);
		const now = new Date();
		if (connectionIdsOverflow(body.connectionIds))
			return fail('Too many connections (max 10)', 400);
		const connectionIds = normalizeConnectionIds(body.connectionIds);
		const runAt = body.runAt ? new Date(body.runAt) : null;
		if (!connectionIds.length) return fail('connectionIds required');
		const revision: unknown = body.approvalRevision;
		if (
			locals.apiKeyScopes?.includes('schedule') &&
			!locals.apiKeyScopes.includes('write') &&
			revision === undefined
		) {
			return fail('approvalRevision required for approved scheduling', 400);
		}
		if (
			revision !== undefined &&
			(typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))
		) {
			return fail('Invalid approvalRevision', 400);
		}
		const review = await approvalSnapshot(locals.db, params.id);
		const currentRevision = approvedRevision(review);
		if (scheduleOnly && identityBoundRevision(review) !== revision) {
			return fail('Reapprove this draft in Fleet Social before MCP scheduling', 409);
		}
		const reviewProblem = approvalSnapshotProblem(
			review,
			connectionIds,
			'exact',
			revision === undefined ? currentRevision : (revision as string)
		);
		if (reviewProblem) return fail(reviewProblem, 409);
		if (!currentRevision) return fail('Review and approve this saved draft before scheduling', 409);
		const runAtProblem = runAtError(body.runAt, now);
		if (runAtProblem) return fail(runAtProblem, 400);
		if (!runAt) return fail('runAt required (ISO date)', 400);

		const conns = await locals.db
			.select()
			.from(connections)
			.where(
				and(
					eq(connections.userId, user.id),
					inArray(connections.id, connectionIds),
					eq(connections.status, 'active')
				)
			);
		if (conns.length !== connectionIds.length)
			return fail('One or more connections not found', 400);

		const classified = scheduleOnly
			? []
			: await classifyConnections(locals.db, params.id, conns, now);
		const alreadyPublished = classified
			.filter((item) => item.kind === 'published')
			.map((item) => item.connectionId);
		const inFlight = classified
			.filter((item) => item.kind === 'inFlight')
			.map((item) => item.connectionId);
		if (!scheduleOnly && (alreadyPublished.length || inFlight.length)) {
			const error = inFlight.length ? 'Already publishing' : 'Already published';
			return fail(error, 409, { alreadyPublished, inFlight });
		}

		let targets;
		if (scheduleOnly) {
			targets = await scheduleApprovedTargetsAtomically(locals.db, {
				draftId: params.id,
				userId: user.id,
				conns,
				runAt,
				now,
				revision: revision as string,
				draftSelectedConnectionIds: review!.draft.selectedConnectionIds ?? '',
				approvalVersion: review!.approvalVersion,
				expectedConnections: review!.destinationRows
			});
		} else {
			const ensured = await ensureTargets(
				locals.db,
				params.id,
				conns,
				'schedule',
				runAt,
				now,
				currentRevision,
				allowsLegacyManualResume(review)
			);
			const blocked = ensured.filter((item) => item.alreadyPublished || item.inFlight);
			if (blocked.length) {
				const inFlightIds = blocked
					.filter((item) => item.inFlight)
					.map((item) => item.target.connectionId);
				const alreadyPublishedIds = blocked
					.filter((item) => item.alreadyPublished)
					.map((item) => item.target.connectionId);
				return fail(inFlightIds.length ? 'Already publishing' : 'Already published', 409, {
					alreadyPublished: alreadyPublishedIds,
					inFlight: inFlightIds
				});
			}
			targets = ensured.map((item) => item.target);
		}

		if (!scheduleOnly) await refreshDraftStatus(locals.db, params.id);
		return ok({ targets, scheduledFor: runAt.toISOString() });
	} catch (err) {
		return handleError(err);
	}
};
