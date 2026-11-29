import { and, eq, isNull } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { decryptJson, encryptJson } from '$lib/server/crypto';
import { first } from '$lib/server/db/client';
import { connections } from '$lib/server/db/schema';
import { fail, handleError, ok } from '$lib/server/http';
import {
	blueskyCreateSession,
	getProvider,
	linkedinVerify,
	threadsVerify,
	youtubeChannel,
	instagramAccount,
	xVerify,
	type ConnectionCredentials
} from '$lib/server/providers';
import { sanitizeMastodonInstanceUrl } from '$lib/server/providers/mastodon';
import { requireSession } from '$lib/server/require';
import { hasCurrentYouTubeConsent } from '$lib/server/youtube-consent';

export const POST: RequestHandler = async ({ params, locals }) => {
	const { id } = params;
	// Authorisation and ownership are settled before any write: a 401/403 from
	// these gates is a credentials problem, never a provider auth failure, and
	// must not reach the expiry write at the bottom of this handler.
	let conn: typeof connections.$inferSelect | undefined;
	try {
		// Session-only: this route refreshes and persists credentials, which is
		// the same class of action as connecting or disconnecting an account —
		// and docs/api.md promises a key cannot rotate credentials. `requireScope`
		// is deliberately not used: a session has no scopes to check.
		const user = requireSession(locals.user, locals.authMethod);
		conn = await first(
			locals.db
				.select()
				.from(connections)
				.where(and(eq(connections.id, id), eq(connections.userId, user.id)))
		);
	} catch (err) {
		return handleError(err);
	}
	if (!conn) return fail('Not found', 404);
	// Tombstoned rows are archive-only: credentials are wiped, so a
	// verify must go through a fresh connect (which revives the row).
	if (conn.status === 'disconnected') {
		return fail('Account disconnected — reconnect to verify', 409);
	}
	if (conn.platform === 'youtube' && !(await hasCurrentYouTubeConsent(locals.db, conn.userId))) {
		return fail('Agree to the current privacy policy in Accounts before checking YouTube', 409);
	}
	// Ownership is proven above, so every write carries the owner filter too.
	const owned = and(eq(connections.id, id), eq(connections.userId, conn.userId));
	let observedCredentialCiphertext = conn.credentialsEncrypted;
	const observedWhere = () =>
		and(
			owned,
			eq(connections.credentialsEncrypted, observedCredentialCiphertext),
			conn.metaJson === null
				? isNull(connections.metaJson)
				: eq(connections.metaJson, conn.metaJson),
			eq(connections.status, conn.status)
		);

	try {
		const creds = await decryptJson<ConnectionCredentials>(
			conn.credentialsEncrypted,
			locals.env.APP_ENCRYPTION_KEY
		);

		if (conn.platform === 'bluesky') {
			const session = await blueskyCreateSession(
				creds.handle || conn.handle || '',
				creds.appPassword || '',
				creds.pdsHost || 'https://bsky.social'
			);
			const updated = await locals.db
				.update(connections)
				.set({
					status: 'active',
					handle: session.handle || conn.handle,
					displayName: session.displayName || conn.displayName,
					avatarUrl: session.avatarUrl || conn.avatarUrl,
					credentialsEncrypted: await encryptJson(
						{ ...creds, ...session },
						locals.env.APP_ENCRYPTION_KEY
					),
					updatedAt: new Date()
				})
				.where(observedWhere())
				.returning({ id: connections.id });
			if (!updated.length)
				return fail('Account changed while verifying — reload and try again', 409);
		} else if (conn.platform === 'linkedin') {
			// Try a refresh first: expired-but-refreshable tokens verify without
			// forcing a manual reconnect. Auth rejection expires the row;
			// transients fall through to verify with the current token.
			let checkCreds = creds;
			const refresher = getProvider('linkedin').refreshIfNeeded;
			if (refresher) {
				try {
					const refreshed = await refresher(creds);
					if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
						checkCreds = refreshed;
						const refreshedCiphertext = await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY);
						const stored = await locals.db
							.update(connections)
							.set({
								credentialsEncrypted: refreshedCiphertext,
								updatedAt: new Date()
							})
							.where(observedWhere())
							.returning({ id: connections.id });
						if (!stored.length)
							return fail('Account changed while verifying — reload and try again', 409);
						observedCredentialCiphertext = refreshedCiphertext;
					}
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 401) {
						const expired = await locals.db
							.update(connections)
							.set({ status: 'expired', updatedAt: new Date() })
							.where(observedWhere())
							.returning({ id: connections.id });
						if (!expired.length)
							return fail('Account changed while verifying — reload and try again', 409);
						return fail('Token expired — reconnect', 401);
					}
				}
			}
			const info = await linkedinVerify(checkCreds);
			const updated = await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.displayName || conn.displayName,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					handle: info.handle || conn.handle,
					updatedAt: new Date()
				})
				.where(observedWhere())
				.returning({ id: connections.id });
			if (!updated.length)
				return fail('Account changed while verifying — reload and try again', 409);
		} else if (conn.platform === 'threads') {
			let checkCreds = creds;
			let expectedCredentialCiphertext = conn.credentialsEncrypted;
			const refresher = getProvider('threads').refreshIfNeeded;
			if (refresher) {
				try {
					const refreshed = await refresher(creds);
					if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
						checkCreds = refreshed;
						const refreshedCiphertext = await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY);
						const stored = await locals.db
							.update(connections)
							.set({
								credentialsEncrypted: refreshedCiphertext,
								updatedAt: new Date()
							})
							.where(
								and(
									owned,
									eq(connections.credentialsEncrypted, expectedCredentialCiphertext),
									eq(connections.metaJson, conn.metaJson),
									eq(connections.status, conn.status)
								)
							)
							.returning({ id: connections.id });
						if (!stored.length) {
							return fail('Account changed while verifying — reload and try again', 409);
						}
						expectedCredentialCiphertext = refreshedCiphertext;
						observedCredentialCiphertext = refreshedCiphertext;
					}
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 401) {
						const expired = await locals.db
							.update(connections)
							.set({ status: 'expired', updatedAt: new Date() })
							.where(observedWhere())
							.returning({ id: connections.id });
						if (!expired.length)
							return fail('Account changed while verifying — reload and try again', 409);
						return fail('Token expired — reconnect', 401);
					}
				}
			}
			const info = await threadsVerify(checkCreds);
			// Persist the resolved username into creds so permalinks keep working
			// even for rows connected before the profile fix (numeric fallback).
			const resolvedUsername = info.handle?.replace(/^@/, '').trim();
			const needsCredsUsername =
				resolvedUsername &&
				resolvedUsername !== checkCreds.threadsUsername &&
				checkCreds.threadsUserId &&
				resolvedUsername !== checkCreds.threadsUserId;
			// /me can report a different user id than the one stored at
			// connect time (the OAuth user_id Meta then refuses to publish
			// to). Persist the healed id so Verify alone repairs the row.
			const needsCredsUserId = Boolean(info.userId) && info.userId !== checkCreds.threadsUserId;
			const credsPatch = {
				...(needsCredsUsername ? { threadsUsername: resolvedUsername } : {}),
				...(needsCredsUserId && info.userId ? { threadsUserId: info.userId } : {})
			};
			let metaPatch: string | undefined;
			if (needsCredsUserId && info.userId) {
				let meta: Record<string, unknown> = {};
				try {
					meta = JSON.parse(conn.metaJson ?? '{}') as Record<string, unknown>;
				} catch {
					// Malformed legacy metadata is repaired with the verified identity.
				}
				metaPatch = JSON.stringify({ ...meta, threadsUserId: info.userId });
			}
			const updated = await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.displayName || conn.displayName,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					handle: info.handle || conn.handle,
					...(Object.keys(credsPatch).length
						? {
								credentialsEncrypted: await encryptJson(
									{ ...checkCreds, ...credsPatch },
									locals.env.APP_ENCRYPTION_KEY
								)
							}
						: {}),
					...(metaPatch ? { metaJson: metaPatch } : {}),
					updatedAt: new Date()
				})
				.where(
					and(
						owned,
						eq(connections.credentialsEncrypted, expectedCredentialCiphertext),
						eq(connections.metaJson, conn.metaJson),
						eq(connections.status, conn.status)
					)
				)
				.returning({ id: connections.id });
			if (!updated.length)
				return fail('Account changed while verifying — reload and try again', 409);
		} else if (conn.platform === 'x') {
			let checkCreds = creds;
			const refresher = getProvider('x').refreshIfNeeded;
			if (refresher) {
				try {
					const refreshed = await refresher(creds);
					if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
						checkCreds = refreshed;
						const refreshedCiphertext = await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY);
						const stored = await locals.db
							.update(connections)
							.set({
								credentialsEncrypted: refreshedCiphertext,
								updatedAt: new Date()
							})
							.where(observedWhere())
							.returning({ id: connections.id });
						if (!stored.length)
							return fail('Account changed while verifying — reload and try again', 409);
						observedCredentialCiphertext = refreshedCiphertext;
					}
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 401) {
						await locals.db
							.update(connections)
							.set({ status: 'expired', updatedAt: new Date() })
							.where(observedWhere());
						return fail('Token expired — reconnect', 401);
					}
				}
			}
			const info = await xVerify(checkCreds);
			const resolvedUsername = info.handle?.replace(/^@/, '').trim();
			const needsCredsUsername =
				resolvedUsername &&
				resolvedUsername !== checkCreds.xUsername &&
				checkCreds.xUserId &&
				resolvedUsername !== checkCreds.xUserId;
			const updated = await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.displayName || conn.displayName,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					handle: info.handle || conn.handle,
					...(needsCredsUsername
						? {
								credentialsEncrypted: await encryptJson(
									{ ...checkCreds, xUsername: resolvedUsername },
									locals.env.APP_ENCRYPTION_KEY
								)
							}
						: {}),
					updatedAt: new Date()
				})
				.where(observedWhere())
				.returning({ id: connections.id });
			if (!updated.length)
				return fail('Account changed while verifying — reload and try again', 409);
		} else if (conn.platform === 'instagram') {
			const refreshed = await getProvider('instagram').refreshIfNeeded!(creds);
			const account = await instagramAccount(refreshed);
			if (creds.instagramUserId && account.id !== creds.instagramUserId)
				return fail('Instagram account changed — reconnect the original account', 409);
			const updated = await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: account.username,
					handle: `@${account.username}`,
					credentialsEncrypted: await encryptJson(
						{ ...refreshed, instagramUserId: account.id, instagramUsername: account.username },
						locals.env.APP_ENCRYPTION_KEY
					),
					updatedAt: new Date()
				})
				.where(observedWhere())
				.returning({ id: connections.id });
			if (!updated.length)
				return fail('Account changed while verifying — reload and try again', 409);
		} else if (conn.platform === 'youtube') {
			const refreshed = await getProvider('youtube').refreshIfNeeded!(creds);
			const channel = await youtubeChannel(refreshed);
			if (creds.youtubeChannelId && channel.id !== creds.youtubeChannelId) {
				return fail('YouTube channel changed — reconnect the original channel', 409);
			}
			const updated = await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: channel.title,
					handle: channel.id,
					avatarUrl: channel.avatarUrl || conn.avatarUrl,
					credentialsEncrypted: await encryptJson(
						{ ...refreshed, youtubeChannelId: channel.id },
						locals.env.APP_ENCRYPTION_KEY
					),
					updatedAt: new Date()
				})
				.where(observedWhere())
				.returning({ id: connections.id });
			if (!updated.length)
				return fail('Account changed while verifying — reload and try again', 409);
		} else if (conn.platform === 'mastodon' && creds.instanceUrl && creds.accessToken) {
			// Re-normalize + re-block stored instances (fail closed on poisoned rows).
			const instanceUrl = sanitizeMastodonInstanceUrl(creds.instanceUrl);
			const res = await fetch(`${instanceUrl}/api/v1/accounts/verify_credentials`, {
				headers: { Authorization: `Bearer ${creds.accessToken}` }
			});
			if (res.status === 401 || res.status === 403) {
				const expired = await locals.db
					.update(connections)
					.set({ status: 'expired', updatedAt: new Date() })
					.where(observedWhere())
					.returning({ id: connections.id });
				if (!expired.length)
					return fail('Account changed while verifying — reload and try again', 409);
				return fail('Mastodon token expired — reconnect', 401);
			}
			if (!res.ok) {
				// Transient (429/5xx/network): keep status, report 502 so the UI
				// does not flap a healthy connection to `expired`.
				return fail('Mastodon verify temporarily unavailable', 502);
			}
			const updated = await locals.db
				.update(connections)
				.set({ status: 'active', updatedAt: new Date() })
				.where(observedWhere())
				.returning({ id: connections.id });
			if (!updated.length)
				return fail('Account changed while verifying — reload and try again', 409);
		}
		return ok({ ok: true, status: 'active' });
	} catch (err) {
		// Only auth failures expire the connection. Transients (network, 5xx,
		// bad stored instance) keep their status so a blip cannot flap a
		// healthy connection to `expired`.
		const status = (err as { status?: number } | null)?.status;
		if (status === 401 || status === 403) {
			const expired = await locals.db
				.update(connections)
				.set({ status: 'expired', updatedAt: new Date() })
				.where(observedWhere())
				.returning({ id: connections.id });
			if (!expired.length)
				return fail('Account changed while verifying — reload and try again', 409);
		}
		return handleError(err);
	}
};
