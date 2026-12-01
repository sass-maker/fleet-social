import type { RequestHandler } from './$types';
import { fail, handleError, ok } from '$lib/server/http';
import { requireSession } from '$lib/server/require';
import {
	readScheduleToken,
	revokeScheduleToken,
	rotateScheduleToken
} from '$lib/server/schedule-token';

export const GET: RequestHandler = async ({ locals }) => {
	try {
		requireSession(locals.user, locals.authMethod);
		return ok(await readScheduleToken(locals.db));
	} catch (err) {
		return handleError(err);
	}
};

export const POST: RequestHandler = async ({ locals }) => {
	try {
		requireSession(locals.user, locals.authMethod);
		const { token, prefix, createdAt } = await rotateScheduleToken(locals.db);
		return ok({ token, prefix, createdAt, rotated: true }, 201);
	} catch (err) {
		return handleError(err);
	}
};

export const DELETE: RequestHandler = async ({ locals }) => {
	try {
		requireSession(locals.user, locals.authMethod);
		const revoked = await revokeScheduleToken(locals.db);
		if (!revoked) return fail('No scheduling token to revoke', 404);
		return ok({ ok: true, revoked: true });
	} catch (err) {
		return handleError(err);
	}
};
