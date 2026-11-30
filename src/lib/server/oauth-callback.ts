import { isRedirect, redirect } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { and, eq, gt, inArray, notExists, or, sql, type SQL } from 'drizzle-orm';
import type { PlatformId } from '$lib/domain/platforms';
import { SESSION_COOKIE } from './auth';
import { encryptJson } from './crypto';
import { first, newId, parseJson, type AppDb } from './db/client';
import { connections, oauthPending, publishTargets } from './db/schema';
import type { AppEnv } from './env';
import { splitOAuthState, verifyOAuthState } from './oauth-state';

type PendingRow = typeof oauthPending.$inferSelect;

export interface CallbackExchange {
	/** Stored encrypted; decrypted by verify/publish, so the shape is the provider's. */
	credentials: Record<string, unknown>;
	displayName?: string | null;
	handle?: string | null;
	avatarUrl?: string | null;
	instanceUrl?: string | null;
	meta: Record<string, unknown>;
}

export interface OAuthCallbackOptions {
	platform: PlatformId;
	/**
	 * Marker the connect route stored in `oauth_pending.instance_url`, used to
	 * tell this provider's pending rows apart. Mastodon stores the real
	 * instance URL there instead, so it passes none.
	 */
	pendingMarker?: string;
	/** Also match an existing row on its instance URL (one row per instance). */
	matchInstanceUrl?: boolean;
	/**
	 * The `meta` key holding the platform's own account id. Reconnecting
	 * matches on it first, so an account whose handle changed revives its row
	 * (and history) instead of gaining a duplicate. A legacy row without an id
	 * can match by handle only when it has no open or attempted delivery.
	 */
	accountIdKey?: string;
	complete(input: {
		pending: PendingRow;
		code: string;
		db: AppDb;
		env: AppEnv;
	}): Promise<CallbackExchange>;
}

/**
 * The stored row for this account. A known provider id is authoritative; a
 * handle cannot safely merge two accounts when either side has an id.
 */
export function findExistingConnection<
	T extends { handle: string | null; metaJson: string | null }
>(candidates: T[], handle: string, accountId: unknown, accountIdKey: string | undefined) {
	if (accountIdKey && typeof accountId === 'string' && accountId) {
		const byId = candidates.find(
			(c) => parseJson<Record<string, unknown>>(c.metaJson, {})[accountIdKey] === accountId
		);
		if (byId) return byId;
		return candidates.find(
			(c) =>
				!parseJson<Record<string, unknown>>(c.metaJson, {})[accountIdKey] &&
				(c.handle ?? '') === handle
		);
	}
	return candidates.find((c) => {
		const storedId = accountIdKey
			? parseJson<Record<string, unknown>>(c.metaJson, {})[accountIdKey]
			: undefined;
		return !storedId && (c.handle ?? '') === handle;
	});
}

export async function hasPotentialDeliveryForConnection(db: AppDb, connectionId: string) {
	return Boolean(
		await first(
			db
				.select({ id: publishTargets.id })
				.from(publishTargets)
				.where(
					and(
						eq(publishTargets.connectionId, connectionId),
						or(
							gt(publishTargets.attemptCount, 0),
							inArray(publishTargets.status, [
								'pending',
								'scheduled',
								'failed',
								'publishing',
								'uncertain'
							])
						)
					)
				)
		)
	);
}

export function noPotentialDeliveryCondition(db: AppDb, connectionId: string): SQL {
	return notExists(
		db
			.select({ id: publishTargets.id })
			.from(publishTargets)
			.where(
				and(
					eq(publishTargets.connectionId, connectionId),
					or(
						gt(publishTargets.attemptCount, 0),
						inArray(publishTargets.status, [
							'pending',
							'scheduled',
							'failed',
							'publishing',
							'uncertain'
						])
					)
				)
			)
	);
}

export async function updateConnectionIfSnapshot(
	db: AppDb,
	observed: typeof connections.$inferSelect,
	data: Partial<typeof connections.$inferInsert>,
	guard?: SQL
): Promise<typeof connections.$inferSelect | null> {
	const changed = await db
		.update(connections)
		.set(data)
		.where(
			and(
				eq(connections.id, observed.id),
				eq(connections.userId, observed.userId),
				eq(connections.credentialsEncrypted, observed.credentialsEncrypted),
				eq(connections.metaJson, observed.metaJson),
				eq(connections.status, observed.status),
				eq(connections.updatedAt, observed.updatedAt),
				...(guard ? [guard] : [])
			)
		)
		.returning();
	return changed[0] ?? null;
}

/**
 * The four connect flows share everything but the token exchange and the
 * credential payload: parameter handling and error redirects, CSRF state
 * verification against the pending row, the upsert that keeps one connection
 * per account, and the pending-row cleanup. Keeping that in one place means a
 * fix to the state check cannot land in three of four routes.
 */
export function createOAuthCallback(opts: OAuthCallbackOptions): RequestHandler {
	return async ({ url, locals, cookies }) => {
		const appUrl = locals.env.APP_URL.replace(/\/$/, '');
		const external = [new URL(appUrl).origin];
		const code = url.searchParams.get('code');
		const state = url.searchParams.get('state');
		const error = url.searchParams.get('error');
		if (error) redirect(302, `${appUrl}/accounts?error=${encodeURIComponent(error)}`, { external });
		if (!code || !state) redirect(302, `${appUrl}/accounts?error=missing_code`, { external });

		const candidate = splitOAuthState(state);
		const pending = candidate
			? await first(locals.db.select().from(oauthPending).where(eq(oauthPending.id, candidate)))
			: null;
		const sessionId = cookies.get(SESSION_COOKIE) ?? (pending ? `machine:${pending.userId}` : null);
		const pendingId = await verifyOAuthState({
			secret: locals.env.AUTH_SECRET,
			state,
			sessionId
		});
		const wrongProvider =
			opts.pendingMarker !== undefined && pending?.instanceUrl !== opts.pendingMarker;
		if (
			!pending ||
			!pendingId ||
			pending.id !== pendingId ||
			pending.expiresAt < new Date() ||
			wrongProvider
		) {
			if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
			redirect(302, `${appUrl}/accounts?error=oauth_expired`, { external });
		}

		try {
			// Snapshot the destination before the provider exchange. If an older
			// OAuth callback finishes after a newer reconnect, its CAS must lose.
			const observedCandidates = await locals.db
				.select()
				.from(connections)
				.where(
					and(
						eq(connections.userId, pending.userId),
						eq(connections.platform, opts.platform),
						...(opts.matchInstanceUrl
							? [eq(connections.instanceUrl, pending.instanceUrl || '')]
							: [])
					)
				);
			const exchanged = await opts.complete({ pending, code, db: locals.db, env: locals.env });
			const encrypted = await encryptJson(exchanged.credentials, locals.env.APP_ENCRYPTION_KEY);
			const now = new Date();
			const data = {
				displayName: exchanged.displayName || exchanged.handle || null,
				handle: exchanged.handle || null,
				avatarUrl: exchanged.avatarUrl || null,
				...(exchanged.instanceUrl !== undefined ? { instanceUrl: exchanged.instanceUrl } : {}),
				credentialsEncrypted: encrypted,
				metaJson: JSON.stringify(exchanged.meta),
				status: 'active' as const,
				updatedAt: now
			};
			let existing = findExistingConnection(
				observedCandidates,
				exchanged.handle || '',
				opts.accountIdKey ? exchanged.meta[opts.accountIdKey] : undefined,
				opts.accountIdKey
			);
			let identityRepairGuard: SQL | undefined;
			if (
				existing &&
				opts.accountIdKey &&
				typeof exchanged.meta[opts.accountIdKey] === 'string' &&
				exchanged.meta[opts.accountIdKey] &&
				!parseJson<Record<string, unknown>>(existing.metaJson, {})[opts.accountIdKey]
			) {
				if (await hasPotentialDeliveryForConnection(locals.db, existing.id)) {
					existing = undefined;
				} else {
					identityRepairGuard = noPotentialDeliveryCondition(locals.db, existing.id);
				}
			}
			if (existing) {
				if (!(await updateConnectionIfSnapshot(locals.db, existing, data, identityRepairGuard)))
					throw new Error('Account changed during reconnect; try connecting again');
			} else if (
				opts.accountIdKey &&
				typeof exchanged.meta[opts.accountIdKey] === 'string' &&
				exchanged.meta[opts.accountIdKey]
			) {
				const providerId = exchanged.meta[opts.accountIdKey] as string;
				const instanceGuard = opts.matchInstanceUrl
					? sql`AND c.instance_url IS ${data.instanceUrl ?? pending.instanceUrl}`
					: sql``;
				await locals.db.all(sql`
					INSERT INTO connections (
						id, user_id, platform, display_name, handle, avatar_url, instance_url,
						credentials_encrypted, meta_json, status, created_at, updated_at
					)
					SELECT ${newId()}, ${pending.userId}, ${opts.platform}, ${data.displayName},
						${data.handle}, ${data.avatarUrl}, ${data.instanceUrl ?? null},
						${data.credentialsEncrypted}, ${data.metaJson}, ${data.status}, ${now.getTime()}, ${now.getTime()}
					WHERE NOT EXISTS (
						SELECT 1 FROM connections c
						WHERE c.user_id = ${pending.userId} AND c.platform = ${opts.platform}
							${instanceGuard}
							AND CASE WHEN json_valid(c.meta_json)
								THEN json_extract(c.meta_json, ${`$.${opts.accountIdKey}`}) END IS ${providerId}
					)
					RETURNING id
				`);
			} else {
				await locals.db.insert(connections).values({
					id: newId(),
					userId: pending.userId,
					platform: opts.platform,
					...data,
					createdAt: now
				});
			}
			await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
			redirect(302, `${appUrl}/accounts?connected=${opts.platform}`, { external });
		} catch (e) {
			if (isRedirect(e)) throw e;
			const message = e instanceof Error ? e.message : 'oauth_failed';
			redirect(302, `${appUrl}/accounts?error=${encodeURIComponent(message)}`, { external });
		}
	};
}
