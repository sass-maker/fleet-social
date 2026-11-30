import { and, eq, type SQL } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { encryptJson } from '$lib/server/crypto';
import { newId, parseJson } from '$lib/server/db/client';
import {
	findExistingConnection,
	hasPotentialDeliveryForConnection,
	noPotentialDeliveryCondition,
	updateConnectionIfSnapshot
} from '$lib/server/oauth-callback';
import { connections } from '$lib/server/db/schema';
import { fail, handleError, ok } from '$lib/server/http';
import { blueskyCreateSession } from '$lib/server/providers';
import { requireSession } from '$lib/server/require';

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const user = requireSession(locals.user, locals.authMethod);
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object') return fail('Invalid JSON body', 400);
		const handle = String(body.handle || '').trim();
		const appPassword = String(body.appPassword || '').trim();
		const pdsHost = String(body.pdsHost || 'https://bsky.social').trim();
		if (!handle || !appPassword) return fail('handle and appPassword required');

		const session = await blueskyCreateSession(handle, appPassword, pdsHost);
		const encrypted = await encryptJson(
			{
				handle: session.handle,
				appPassword,
				accessJwt: session.accessJwt,
				refreshJwt: session.refreshJwt,
				did: session.did,
				pdsHost: session.pdsHost
			},
			locals.env.APP_ENCRYPTION_KEY
		);
		// Matched on the DID first: a Bluesky handle is a domain and can change,
		// and a changed handle must revive the account's row, not add a second.
		let existing = findExistingConnection(
			await locals.db
				.select()
				.from(connections)
				.where(and(eq(connections.userId, user.id), eq(connections.platform, 'bluesky'))),
			session.handle ?? '',
			session.did,
			'did'
		);
		let identityRepairGuard: SQL | undefined;
		if (existing && !parseJson<Record<string, unknown>>(existing.metaJson, {}).did) {
			if (await hasPotentialDeliveryForConnection(locals.db, existing.id)) {
				existing = undefined;
			} else {
				identityRepairGuard = noPotentialDeliveryCondition(locals.db, existing.id);
			}
		}
		const now = new Date();
		const data = {
			displayName: session.displayName || session.handle || null,
			handle: session.handle || null,
			avatarUrl: session.avatarUrl || null,
			credentialsEncrypted: encrypted,
			metaJson: JSON.stringify({ did: session.did, pdsHost: session.pdsHost }),
			status: 'active',
			updatedAt: now
		};
		const connection = existing
			? await updateConnectionIfSnapshot(locals.db, existing, data, identityRepairGuard)
			: (
					await locals.db
						.insert(connections)
						.values({
							id: newId(),
							userId: user.id,
							platform: 'bluesky',
							...data,
							createdAt: now
						})
						.returning()
				)[0];

		if (!connection) return fail('Account changed during reconnect; try again', 409);
		return ok({
			connection: {
				id: connection.id,
				platform: connection.platform,
				handle: connection.handle,
				displayName: connection.displayName,
				status: connection.status
			}
		});
	} catch (err) {
		return handleError(err);
	}
};
