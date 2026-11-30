import { and, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { isLocalAppUrl } from '$lib/domain/app-url';
import { LEASE_REFRESH_MS, STALE_CLAIM_MS } from '$lib/domain/due-jobs';
import type { PublishResult } from '$lib/server/providers/types';
import {
	isThreadsAuthFailure,
	isThreadsMediaFetchFailure,
	parseThreadsMetaMarker
} from '$lib/domain/threads-error';
import { decodeImageDimensions } from './image-dimensions';
import { parsePollConfig } from '$lib/domain/poll';
import { signPublicMediaUrl } from './public-media';
import { joinThreadTexts, resolvePublishSegments } from '$lib/domain/thread-segments';
import { targetRecordKey } from '$lib/domain/tid';
import { decryptJson, encryptJson } from './crypto';
import { chunkIds, first, newId, parseJson, type AppDb } from './db/client';
import {
	connections,
	draftMedia,
	drafts,
	draftVariants,
	publishAttempts,
	publishTargets
} from './db/schema';
import type { AppEnv } from './env';
import {
	classifyProviderError,
	getProvider,
	ProviderError,
	PublishPartialError,
	type ConnectionCredentials,
	type FetchLike,
	type PublishCheckpoint,
	type MediaStore,
	type NormalizedPost,
	type PlatformId,
	type YoutubeUploadState,
	YoutubeUploadInterrupted,
	YoutubeUploadUncertain,
	InstagramProcessingPending,
	InstagramUploadUncertain,
	type InstagramUploadState
} from './providers';
import { providerFetch } from './providers/timed-fetch';
import { countingFetch, type SubrequestBudget } from './budget';
import {
	approvalSnapshot,
	approvalSnapshotProblem,
	approvedProviderIdentity,
	approvedRevision
} from './draft-approval';
import type { PublishTargetRow } from './publish-plan';
import { hasCurrentYouTubeConsent } from './youtube-consent';

/** Scheduler stops auto-retrying a target after this many claims; manual retry stays available. */
export const MAX_PUBLISH_ATTEMPTS = 5;

// Exponential backoff for retryable failures: 1m, 2m, 4m, 8m … capped at 30m.
// Without this, a 429 parks as past-due `scheduled` and the next tick hammers
// the provider immediately, burning all 5 attempts in seconds.
export function retryDelayMs(attempt: number): number {
	return Math.min(60_000 * 2 ** Math.max(0, attempt - 1), 30 * 60_000);
}

/**
 * Should this failure expire the connection? Typed 403 (forbidden) must
 * NOT: the credential was accepted but the action was refused
 * (policy/permission). Legacy regex keeps 401-shape matching for untyped
 * errors; 403/forbidden were deliberately removed from it. Meta permission
 * failures arrive as HTTP 400, so status-based matching never sees them —
 * isThreadsPermissionFailure covers that Threads-scoped shape below.
 */
export function isThreadsPermissionFailure(message: string): boolean {
	return isThreadsAuthFailure(message);
}

/**
 * A Threads failure carrying a parsed `[meta code[.subcode]]` marker is
 * ground truth: only codes 190/200 mean the credential died. This matters
 * because unrelated Threads content errors contain auth-looking words —
 * 4279004 says the carousel children are "invalid, non-existent or
 * expired", and the generic "expired" regex used to mark a perfectly good
 * account expired. Markerless messages keep the legacy regex rules.
 */
export function isAuthFailure(err: unknown, message: string): boolean {
	const classified = classifyProviderError(err);
	if (classified.code === 'auth') return true;
	if (classified.code !== undefined) return false;
	// Container processing failures are content/transient errors, never
	// credential ones: the word "expired" in an EXPIRED container status must
	// not expire a healthy account.
	if (/^Threads media container /i.test(message)) return false;
	if (parseThreadsMetaMarker(message)) return isThreadsAuthFailure(message);
	return (
		/401|unauthorized|invalid credentials|expired/i.test(message) ||
		isThreadsPermissionFailure(message)
	);
}

/**
 * Should this failure auto-retry with backoff? Structured codes decide when
 * present; otherwise legacy message matching applies unchanged (so an
 * unclassified 500 stays retryable exactly as before).
 */
export function isFailureRetryable(err: unknown, message: string): boolean {
	if (err instanceof PublishApprovalError) return false;
	const classified = classifyProviderError(err);
	if (classified.code) return classified.retryable === true;
	return isRetryableError(message);
}

class PublishApprovalError extends Error {}

type PublishApprovalContext = {
	draftId: string;
	approvalRevision: string | null;
	approvalFingerprint?: string;
};

/**
 * Retryable failures stay claimable — the target is rescheduled with backoff
 * by markFailed below, so a scheduler tick finishes it without the user
 * clicking Retry. Only non-retryable failures (auth, content limits, policy)
 * park as `failed`. An exhausted attempt budget also parks (caller decides).
 */
export function statusAfterFailedPublish(opts: {
	retryable: boolean;
	scheduledFor?: Date | string | null;
	now?: Date;
}): 'scheduled' | 'failed' {
	return opts.retryable ? 'scheduled' : 'failed';
}

export async function buildNormalizedPost(
	db: AppDb,
	draftId: string,
	platform: string
): Promise<NormalizedPost> {
	const draft = await first(db.select().from(drafts).where(eq(drafts.id, draftId)));
	if (!draft) throw new Error('Draft not found');
	const variants = await db.select().from(draftVariants).where(eq(draftVariants.draftId, draftId));
	const media = await db.select().from(draftMedia).where(eq(draftMedia.draftId, draftId));
	return normalizeDraftContent(draft, variants, media, platform);
}

function normalizeDraftContent(
	draft: typeof drafts.$inferSelect,
	variants: (typeof draftVariants.$inferSelect)[],
	attachments: (typeof draftMedia.$inferSelect)[],
	platform: string
): NormalizedPost {
	const media = [...attachments].sort(
		(a, b) => a.sortOrder - b.sortOrder || a.storageKey.localeCompare(b.storageKey)
	);
	const variant = variants.find((v) => v.platform === platform);
	const body = variant?.body ?? draft.baseBody;
	const videoTitle = platform === 'youtube' ? { title: draft.title ?? undefined } : {};
	const options = parseJson<Record<string, unknown>>(variant?.optionsJson, {});

	const toAttachment = (m: (typeof media)[number]) => ({
		storageKey: m.storageKey,
		mime: m.mime,
		size: m.size,
		alt: m.altText || undefined,
		width: m.width ?? undefined,
		height: m.height ?? undefined
	});

	const mediaForSegment = (segmentIndex: number) =>
		media.filter((m) => (m.segmentIndex ?? 0) === segmentIndex).map(toAttachment);
	const segmentHasMedia = (segmentIndex: number) =>
		media.some((m) => (m.segmentIndex ?? 0) === segmentIndex);

	const postOptions: NonNullable<NormalizedPost['options']> = {
		visibility:
			options.visibility === 'unlisted' ||
			options.visibility === 'private' ||
			options.visibility === 'direct' ||
			options.visibility === 'public'
				? options.visibility
				: platform === 'youtube'
					? 'private'
					: 'public',
		spoilerText: typeof options.spoilerText === 'string' ? options.spoilerText : undefined,
		langs: Array.isArray(options.langs) ? (options.langs as string[]) : undefined,
		poll: parsePollConfig(options.poll) ?? undefined
	};

	const segmentsOpt = options.threadSegments as string[] | undefined;
	if (platform === 'youtube' || platform === 'instagram') {
		const description = joinThreadTexts(
			segmentsOpt?.length
				? segmentsOpt
				: resolvePublishSegments(body, segmentHasMedia).map((s) => s.text)
		);
		return {
			...videoTitle,
			text: description,
			media: media.length ? media.map(toAttachment) : undefined,
			options: postOptions
		};
	}
	if (segmentsOpt && segmentsOpt.length > 1) {
		const thread = segmentsOpt.map((text, i) => {
			const segMedia = mediaForSegment(i);
			return { text, media: segMedia.length ? segMedia : undefined, options: postOptions };
		});
		return {
			...videoTitle,
			text: segmentsOpt[0] || '',
			media: mediaForSegment(0).length ? mediaForSegment(0) : undefined,
			thread,
			options: postOptions
		};
	}

	const resolved = resolvePublishSegments(body, segmentHasMedia);
	if (resolved.length > 1) {
		const thread = resolved.map(({ text, segmentIndex }) => {
			const segMedia = mediaForSegment(segmentIndex);
			return { text, media: segMedia.length ? segMedia : undefined, options: postOptions };
		});
		const firstMedia = mediaForSegment(resolved[0].segmentIndex);
		return {
			...videoTitle,
			text: resolved[0].text,
			media: firstMedia.length ? firstMedia : undefined,
			thread,
			options: postOptions
		};
	}

	const only = resolved[0];
	const singleMedia = mediaForSegment(only.segmentIndex);
	return {
		...videoTitle,
		text: only.text,
		media: singleMedia.length ? singleMedia : undefined,
		options: postOptions
	};
}

const isVideoMedia = (m: { mime?: string | null }): boolean =>
	(m.mime ?? '').toLowerCase().startsWith('video/');

async function hydrateMedia(content: NormalizedPost, store: MediaStore): Promise<NormalizedPost> {
	const fill = async (post: NormalizedPost): Promise<NormalizedPost> => {
		const media = post.media
			? await Promise.all(
					post.media.map(async (m) => {
						let next = m;
						if (!next.bytes && next.storageKey) {
							const bytes = await store.get(next.storageKey);
							if (bytes) next = { ...next, bytes };
						}
						// Backfill dims for rows uploaded before width/height were stored.
						// Correct dims fix Bluesky letterboxing; omit when undecodable.
						if (
							(!next.width || !next.height) &&
							next.bytes &&
							!(next.mime || '').toLowerCase().startsWith('video/')
						) {
							try {
								const dims = decodeImageDimensions(next.bytes);
								if (dims) next = { ...next, width: dims.width, height: dims.height };
							} catch {
								/* omit */
							}
						}
						return next;
					})
				)
			: undefined;
		const thread = post.thread ? await Promise.all(post.thread.map(fill)) : undefined;
		return { ...post, media, thread };
	};
	return fill(content);
}
/**
 * URL handed to providers that fetch media server-side (Threads). A
 * configured public media origin (an R2 custom domain behind Cloudflare
 * cache, for example) is served directly: no Worker hop and no signature to
 * mint, and the CDN absorbs Meta's repeated crawls. Keys carry 64 bits of
 * randomness, so unguessable URLs are the access control there — and those URLs
 * never expire, so a leaked one stays valid. Without it, fall back to the
 * short-lived signed Worker route.
 */
export function publicMediaUrlFor(env: AppEnv, storageKey: string): Promise<string> | string {
	const base = httpsBaseUrl(env.MEDIA_PUBLIC_BASE_URL);
	if (base) return `${base}/${encodeURIComponent(storageKey)}`;
	return signPublicMediaUrl(env.APP_ENCRYPTION_KEY, env.APP_URL, storageKey);
}

/** Normalized https origin, or null when unset/malformed (fall back). */
function httpsBaseUrl(raw: string | undefined): string | null {
	const value = raw?.trim().replace(/\/+$/, '');
	if (!value) return null;
	try {
		return new URL(value).protocol === 'https:' ? value : null;
	} catch {
		return null;
	}
}

/**
 * Roughly how many subrequests publishing this content will take from here:
 * the database writes around the publish, one storage read per attachment,
 * and the platform's own calls (uploads, status polls, the post itself). An
 * estimate, deliberately generous — it only decides whether a second or later
 * target in one request starts now or on the next tick.
 */
export function publishCallEstimate(platform: string, content: NormalizedPost): number {
	const segments = content.thread && content.thread.length > 0 ? content.thread : [content];
	const media = segments.flatMap((s) => s.media ?? []);
	const images = media.filter((m) => !isVideoMedia(m));
	const videos = media.filter(isVideoMedia);
	const hasLink = (s: NormalizedPost) => /https?:\/\//i.test(s.text || '');
	// Claim, connection, attempt row, resume lookup, success, attempt summary
	// and draft status, a checkpoint per segment, and one more for whichever of
	// a credential write, a lease renewal or a connection-status fix happens.
	const database = 12 + segments.length;
	const storage = media.length;
	let platformCalls = 1;
	switch (platform) {
		case 'x':
			for (const m of images) {
				const chunks = Math.max(1, Math.ceil((m.size ?? m.bytes?.length ?? 0) / 5_000_000));
				// init + appends + finalize + up to two alt-text calls, and status
				// polls for a GIF.
				platformCalls += 4 + chunks + ((m.mime || '').toLowerCase() === 'image/gif' ? 5 : 0);
			}
			platformCalls += segments.length;
			break;
		case 'mastodon':
			// Upload, plus a couple of polls while the instance processes it.
			platformCalls += images.length * 3 + segments.length;
			break;
		case 'bluesky':
			platformCalls += images.length + segments.length;
			// A link card: page fetch (and a redirect), image fetch, blob upload.
			platformCalls += segments.filter((s) => !(s.media ?? []).length && hasLink(s)).length * 4;
			break;
		case 'linkedin':
			platformCalls += images.length * 2 + 1;
			for (const v of videos) {
				platformCalls += 2 + Math.max(1, Math.ceil((v.size ?? v.bytes?.length ?? 0) / 4_194_304));
			}
			if (!media.length && hasLink(content)) platformCalls += 5;
			break;
		case 'youtube':
			platformCalls +=
				3 + videos.reduce((sum, v) => sum + Math.ceil((v.size ?? 0) / 16_777_216) * 3, 0);
			break;
		case 'threads':
			// Container, a couple of status polls and the publish per post; a
			// carousel adds a container and polls per item; the permalink lookup
			// and the identity check run once.
			platformCalls += segments.length * 4 + images.length * 3 + 4;
			break;
		default:
			platformCalls += segments.length * 3 + media.length * 3;
	}
	return database + storage + platformCalls;
}

/** Calls the caller still needs after a publish returns (reads for the
 *  response, the draft status, the failure digest on a tick). */
export const PUBLISH_RESERVE_CALLS = 6;

export async function publishTarget(
	db: AppDb,
	env: AppEnv,
	store: MediaStore,
	targetId: string,
	options: {
		fetchImpl?: FetchLike;
		now?: Date;
		/** Counts this request's subrequests; see $lib/server/budget. */
		budget?: SubrequestBudget | null;
		/** The first target of a request always runs, whatever the budget says:
		 *  deferring it would only defer it again on every tick. */
		mustTry?: boolean;
	} = {}
): Promise<{
	status: string;
	remotePostId?: string;
	error?: string;
	skipped?: boolean;
	/** Not started: it might not finish inside this request's budget. The row
	 *  is untouched and still due, so the next tick publishes it. */
	deferred?: boolean;
}> {
	const now = options.now ?? new Date();
	const target = await first(
		db.select().from(publishTargets).where(eq(publishTargets.id, targetId))
	);
	if (!target) return { status: 'failed', error: 'Target not found' };
	// `published` is the authoritative signal, not the id: a provider that
	// answers 200 without an id (or a response we cannot parse) still published
	// the post, and reposting it because the id is missing is far worse than a
	// row without a permalink.
	if (target.status === 'published' || target.remotePostId) {
		return { status: 'published', remotePostId: target.remotePostId ?? undefined, skipped: true };
	}
	if (target.status === 'cancelled') {
		return { status: 'cancelled', error: 'Target cancelled' };
	}
	if (target.status === 'uncertain') {
		return {
			status: 'uncertain',
			error: 'Check the social account before retrying',
			skipped: true
		};
	}
	if (
		target.status === 'publishing' &&
		target.updatedAt <= new Date(now.getTime() - STALE_CLAIM_MS)
	) {
		const unfinished = await first(
			db
				.select({ id: publishAttempts.id })
				.from(publishAttempts)
				.where(
					and(eq(publishAttempts.publishTargetId, targetId), isNull(publishAttempts.finishedAt))
				)
		);
		if (unfinished) {
			const parked = await db
				.update(publishTargets)
				.set({
					status: 'uncertain',
					jobId: null,
					errorMessage:
						'The worker stopped during a provider request. Check the social account before retrying.',
					updatedAt: now
				})
				.where(
					and(
						eq(publishTargets.id, targetId),
						eq(publishTargets.status, 'publishing'),
						eq(publishTargets.attemptCount, target.attemptCount),
						lte(publishTargets.updatedAt, new Date(now.getTime() - STALE_CLAIM_MS))
					)
				)
				.returning({ id: publishTargets.id });
			if (parked.length) await refreshDraftStatus(db, target.draftId);
			return {
				status: 'uncertain',
				error: 'Check the social account before retrying',
				skipped: true
			};
		}
	}
	const sameRevision = target.approvalRevision
		? eq(publishTargets.approvalRevision, target.approvalRevision)
		: isNull(publishTargets.approvalRevision);
	const review = await approvalSnapshot(db, target.draftId);
	const reviewRevision = approvedRevision(review);
	const problemAtClaim = approvalSnapshotProblem(
		review,
		[target.connectionId],
		'subset',
		target.approvalRevision
	);
	if (problemAtClaim || !review || !reviewRevision) {
		const reviewProblem = problemAtClaim ?? 'Review and approve this saved draft before publishing';
		const parked = await db
			.update(publishTargets)
			.set({ status: 'failed', errorMessage: reviewProblem, jobId: null, updatedAt: now })
			.where(
				and(
					eq(publishTargets.id, targetId),
					isNull(publishTargets.remotePostId),
					sameRevision,
					eq(publishTargets.attemptCount, target.attemptCount),
					inArray(publishTargets.status, ['pending', 'scheduled', 'failed'])
				)
			)
			.returning({ id: publishTargets.id });
		if (parked.length) await refreshDraftStatus(db, target.draftId);
		return {
			status: parked.length ? 'failed' : target.status,
			error: reviewProblem,
			skipped: true
		};
	}
	const checkedApproval = {
		draftId: target.draftId,
		approvalRevision: reviewRevision,
		approvalFingerprint: review.hash
	};

	// Fail fast when the stored credential cannot possibly work (expired
	// token with no refresh path): mark the connection expired and park the
	// target WITHOUT burning an attempt. The WHERE excludes scheduled rows
	// so future schedules are never touched here.
	let knownPlatform: string | null = null;
	let providerStarted = false;
	try {
		const preConn = await first(
			db.select().from(connections).where(eq(connections.id, target.connectionId))
		);
		if (preConn) {
			knownPlatform = preConn.platform;
			const provider = getProvider(preConn.platform as PlatformId);
			const reason = provider.refreshImpossibleReason?.(
				await decryptJson<ConnectionCredentials>(
					preConn.credentialsEncrypted,
					env.APP_ENCRYPTION_KEY
				)
			);
			if (reason) {
				const expired = await setConnectionStatusIfCurrent(db, preConn, 'expired', now);
				if (expired) {
					const parked = await db
						.update(publishTargets)
						.set({ status: 'failed', errorMessage: reason, jobId: null, updatedAt: now })
						.where(
							and(
								eq(publishTargets.id, targetId),
								isNull(publishTargets.remotePostId),
								inArray(publishTargets.status, ['pending', 'failed'])
							)
						)
						.returning({ id: publishTargets.id });
					// A concurrent claim may have moved the row (publishing /
					// published): only short-circuit when we actually parked it.
					if (parked.length) {
						await refreshDraftStatus(db, target.draftId);
						return { status: 'failed', error: reason };
					}
				}
			}
		}
	} catch {
		// Any unexpected failure here (bad ciphertext, unknown platform)
		// falls through to the normal claim flow, which handles it.
	}

	// Built before the claim when there is a budget to check it against, so a
	// target that would not fit is left exactly as it was.
	if (options.budget && !options.mustTry && knownPlatform) {
		try {
			const prebuilt = normalizeDraftContent(
				review.draft,
				review.variants,
				review.media,
				knownPlatform
			);
			const needed = publishCallEstimate(knownPlatform, prebuilt) + PUBLISH_RESERVE_CALLS;
			if (options.budget.remaining < needed) {
				return { status: target.status, skipped: true, deferred: true };
			}
		} catch {
			// Invalid draft content is reported by the normal publish path.
		}
	}

	const claimedGeneration = target.attemptCount + 1;
	const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
	const claimed = await db
		.update(publishTargets)
		.set({
			status: 'publishing',
			attemptCount: claimedGeneration,
			updatedAt: now
		})
		.where(
			and(
				eq(publishTargets.id, targetId),
				eq(publishTargets.attemptCount, target.attemptCount),
				sameRevision,
				or(
					inArray(publishTargets.status, ['pending', 'failed']),
					and(eq(publishTargets.status, 'scheduled'), lte(publishTargets.scheduledFor, now)),
					and(
						eq(publishTargets.status, 'publishing'),
						isNull(publishTargets.remotePostId),
						lte(publishTargets.updatedAt, staleBefore)
					)
				)
			)
		)
		.returning({ id: publishTargets.id });

	if (!claimed.length) {
		const latest = await first(
			db.select().from(publishTargets).where(eq(publishTargets.id, targetId))
		);
		if (latest?.status === 'published' || latest?.remotePostId) {
			return {
				status: 'published',
				remotePostId: latest.remotePostId ?? undefined,
				skipped: true
			};
		}
		return { status: latest?.status ?? 'failed', skipped: true };
	}

	const conn = await first(
		db.select().from(connections).where(eq(connections.id, target.connectionId))
	);
	if (!conn) {
		await markFailed(db, targetId, target.draftId, null, 'Connection not found', claimedGeneration);
		return { status: 'failed', error: 'Connection not found' };
	}

	const attemptId = newId();
	await db.insert(publishAttempts).values({
		id: attemptId,
		publishTargetId: targetId,
		startedAt: new Date(),
		success: false
	});
	let youtubeUploadStateEnc: string | null = null;
	let instagramUploadStateEnc: string | null = null;
	let authSnapshot = conn;

	// Segment-level checkpoint: a Worker abort mid-thread leaves the target
	// claimed with no attempt summary, and the stale-claim reclaim would then
	// publish from segment 0 again (duplicate live posts). Persisting each
	// segment as it lands lets lastPartialResume pick up where it left off.
	// Best effort: a checkpoint write must never fail a live publish, and
	// markFailed overwrites the row with the authoritative partial summary.
	// Claim lease. The reclaim path treats a row whose updatedAt is older than
	// STALE_CLAIM_MS as dead, but only the claim ever wrote that timestamp: a
	// slow publish (multi-segment thread, several large uploads) could outlive
	// the window while still running, and an overlapping tick would then claim
	// the same row and post it twice. Renew while this publish is alive.
	// Throttled to LEASE_REFRESH_MS so a normal publish costs no extra writes.
	let leaseAt = Date.now();
	const renewLease = async () => {
		if (Date.now() - leaseAt < LEASE_REFRESH_MS) return;
		try {
			await db
				.update(publishTargets)
				.set({ updatedAt: new Date() })
				.where(
					and(
						eq(publishTargets.id, targetId),
						eq(publishTargets.status, 'publishing'),
						eq(publishTargets.attemptCount, claimedGeneration)
					)
				);
			leaseAt = Date.now();
		} catch {
			// Best effort: the success write is fenced on attemptCount, so a
			// missed renewal can only cost a redundant reclaim later.
		}
	};

	const checkpoint = async (state: PublishCheckpoint) => {
		await renewLease();
		try {
			await db
				.update(publishAttempts)
				.set({
					responseSummary: JSON.stringify({
						segmentIds: state.segmentIds,
						segmentCids: state.segmentCids,
						remoteUrl: state.remoteUrl ?? null,
						checkpoint: true
					})
				})
				.where(eq(publishAttempts.id, attemptId));
		} catch {
			// Best effort only.
		}
	};

	try {
		if (conn.platform === 'youtube' && !(await hasCurrentYouTubeConsent(db, conn.userId))) {
			throw new Error(
				'Agree to the current privacy policy in Accounts before uploading to YouTube'
			);
		}
		const creds = await decryptJson<ConnectionCredentials>(
			conn.credentialsEncrypted,
			env.APP_ENCRYPTION_KEY
		);
		const meta = parseJson<{ maxCharacters?: number; handle?: string }>(conn.metaJson, {});
		const provider = getProvider(conn.platform as PlatformId);
		const approved = await approvalSnapshot(db, target.draftId);
		const problem = approvalSnapshotProblem(approved, [conn.id], 'subset', reviewRevision);
		if (!approved || problem || approved.hash !== review.hash) {
			throw new PublishApprovalError(
				problem ?? 'The draft or its destination changed before publishing'
			);
		}
		if (conn.userId !== approved.draft.userId || conn.status === 'disconnected') {
			throw new PublishApprovalError('The approved destination is no longer connected');
		}
		const baseContent = normalizeDraftContent(
			approved.draft,
			approved.variants,
			approved.media,
			conn.platform
		);
		const content =
			conn.platform === 'youtube' || conn.platform === 'instagram'
				? baseContent
				: await hydrateMedia(baseContent, store);
		// A row uploaded before the feature was switched off (or on another
		// instance) must fail with something a person can act on.
		if (
			!env.videoUploadEnabled &&
			!(conn.platform === 'youtube' && env.youtubeUploadEnabled) &&
			!(conn.platform === 'instagram' && env.instagramUploadEnabled) &&
			(content.media ?? []).some(isVideoMedia)
		) {
			throw new Error('Video uploads are not enabled on this instance');
		}

		const issues = provider.validate(content, {
			maxCharacters: meta.maxCharacters,
			handle: meta.handle || conn.handle || undefined
		});
		if (issues.length) throw new Error(issues.map((i) => i.message).join('; '));

		const baseFetch = options.fetchImpl ?? providerFetch;
		const fetchImpl = options.budget ? countingFetch(baseFetch, options.budget) : baseFetch;
		let workingCreds = creds;
		let effectiveConn = conn;
		let effectiveMeta: typeof meta = meta;
		let credentialCiphertext = conn.credentialsEncrypted;
		if (provider.refreshIfNeeded) {
			const refreshed = await refreshWithStoredRetry(db, env, conn, creds, (c) =>
				provider.refreshIfNeeded!(c, fetchImpl)
			);
			workingCreds = refreshed.credentials;
			effectiveConn = refreshed.sourceConnection;
			effectiveMeta = parseJson<typeof meta>(effectiveConn.metaJson, {});
			credentialCiphertext = effectiveConn.credentialsEncrypted;
			if (JSON.stringify(workingCreds) !== JSON.stringify(creds)) {
				const saved = await persistCredentialsIfCurrent(
					db,
					env,
					checkedApproval,
					effectiveConn,
					credentialCiphertext,
					workingCreds
				);
				workingCreds = saved.credentials;
				effectiveConn = saved.connection;
				authSnapshot = saved.connection;
				effectiveMeta = parseJson<typeof meta>(saved.connection.metaJson, {});
				credentialCiphertext = saved.connection.credentialsEncrypted;
			}
		}

		// Identity healing: reconcile stored credentials with the live one
		// (Threads: the user id GET /me reports). Persisting makes the
		// correction permanent instead of re-deriving it on every retry, and
		// proves the token works — so a stale `expired` flag clears too.
		if (provider.alignCredentials) {
			const aligned = await provider.alignCredentials(workingCreds, effectiveMeta, fetchImpl);
			if (aligned) {
				const saved = await persistCredentialsIfCurrent(
					db,
					env,
					checkedApproval,
					effectiveConn,
					credentialCiphertext,
					aligned,
					true
				);
				workingCreds = saved.credentials;
				effectiveConn = saved.connection;
				authSnapshot = saved.connection;
				effectiveMeta = parseJson<typeof meta>(saved.connection.metaJson, {});
				credentialCiphertext = saved.connection.credentialsEncrypted;
			}
		}

		{
			// Refresh and alignment are network calls. A reconnect can replace the
			// row behind this target while either is in flight, so re-read both the
			// approval and connection immediately before handing credentials to a
			// publishing provider.
			const [latestConnection, latestApproval] = await Promise.all([
				first(db.select().from(connections).where(eq(connections.id, conn.id))),
				approvalSnapshot(db, target.draftId)
			]);
			const latestProblem = approvalSnapshotProblem(
				latestApproval,
				[conn.id],
				'subset',
				reviewRevision
			);
			if (latestProblem || latestApproval?.hash !== review.hash) {
				throw new PublishApprovalError(
					latestProblem ?? 'The draft or its destination changed before publishing'
				);
			}
			if (
				!latestConnection ||
				latestConnection.userId !== conn.userId ||
				latestConnection.platform !== conn.platform ||
				latestConnection.status === 'disconnected'
			) {
				throw new PublishApprovalError('The approved destination is no longer connected');
			}
			if (latestConnection.credentialsEncrypted !== credentialCiphertext) {
				workingCreds = await decryptJson<ConnectionCredentials>(
					latestConnection.credentialsEncrypted,
					env.APP_ENCRYPTION_KEY
				);
				await assertApprovedCredentials(db, checkedApproval, latestConnection, workingCreds);
				effectiveConn = latestConnection;
				authSnapshot = latestConnection;
				effectiveMeta = parseJson<typeof meta>(latestConnection.metaJson, {});
			}
			const providerIdentity = approvedProviderIdentity(latestApproval, conn.id);
			const credentialIdentity = connectionCredentialIdentity(conn.platform, workingCreds);
			if (providerIdentity && credentialIdentity !== providerIdentity) {
				throw new PublishApprovalError(
					'The approved provider account changed. Review the draft before publishing'
				);
			}
		}

		const resumeFrom = await lastPartialResume(db, targetId);
		const videoDraft =
			conn.platform === 'youtube' || conn.platform === 'instagram'
				? target.approvalRevision
					? { approvalHash: target.approvalRevision }
					: await first(
							db
								.select({ approvalHash: drafts.approvalHash })
								.from(drafts)
								.where(eq(drafts.id, target.draftId))
						)
				: null;
		if (
			(conn.platform === 'youtube' || conn.platform === 'instagram') &&
			!videoDraft?.approvalHash
		) {
			throw new Error('Approve the video draft before upload');
		}
		const youtubeState =
			conn.platform === 'youtube'
				? await lastYoutubeUploadState(db, targetId, env.APP_ENCRYPTION_KEY)
				: null;
		const instagramState =
			conn.platform === 'instagram'
				? await lastInstagramUploadState(db, targetId, env.APP_ENCRYPTION_KEY)
				: null;
		// The upload-heavy part of a publish lives inside provider.publish; make
		// sure the lease is current before handing over to it.
		await renewLease();
		// Keep the claim warm while the provider works. A single large upload can
		// outlive STALE_CLAIM_MS, and providers only checkpoint after a segment
		// lands — so without this the row looks abandoned mid-upload, an
		// overlapping tick reclaims it, and the post goes out twice.
		const heartbeat = setInterval(
			() => {
				void renewLease();
			},
			Math.max(30_000, Math.floor(LEASE_REFRESH_MS / 2))
		);
		let result: PublishResult;
		try {
			providerStarted = true;
			result = await provider.publish(
				content,
				workingCreds,
				{
					maxCharacters: effectiveMeta.maxCharacters,
					handle: effectiveMeta.handle || effectiveConn.handle || undefined
				},
				fetchImpl,
				{
					resume: resumeFrom ?? undefined,
					allowLocalHosts: isLocalAppUrl(env.APP_URL),
					mediaUrlFor: (storageKey: string) => publicMediaUrlFor(env, storageKey),
					...(conn.platform === 'youtube' && videoDraft?.approvalHash
						? {
								youtube: {
									state: youtubeState,
									approvalHash: videoDraft.approvalHash,
									mediaStore: store,
									async saveState(state: YoutubeUploadState) {
										const encrypted = await encryptJson(state, env.APP_ENCRYPTION_KEY);
										await db
											.update(publishAttempts)
											.set({ responseSummary: JSON.stringify({ youtubeUpload: encrypted }) })
											.where(eq(publishAttempts.id, attemptId));
										youtubeUploadStateEnc = encrypted;
									}
								}
							}
						: {}),
					...(conn.platform === 'instagram' && videoDraft?.approvalHash
						? {
								instagram: {
									state: instagramState,
									approvalHash: videoDraft.approvalHash,
									async saveState(state: InstagramUploadState) {
										const encrypted = await encryptJson(state, env.APP_ENCRYPTION_KEY);
										await db
											.update(publishAttempts)
											.set({ responseSummary: JSON.stringify({ instagramUpload: encrypted }) })
											.where(eq(publishAttempts.id, attemptId));
										instagramUploadStateEnc = encrypted;
									}
								}
							}
						: {}),
					checkpoint,
					// Deliberately not attempt-scoped: the whole point is that a
					// retry of the same target and segment carries the same key, so
					// a provider that saw the first request recognises the second.
					idempotencyKey: (segmentIndex: number) => `${targetId}:${segmentIndex}`,
					recordKey: (segmentIndex: number) =>
						targetRecordKey(targetId, target.createdAt.getTime(), segmentIndex)
				}
			);
		} finally {
			clearInterval(heartbeat);
		}

		const published = await db
			.update(publishTargets)
			.set({
				status: 'published',
				remotePostId: result.remotePostId,
				remoteUrl: result.remoteUrl || null,
				errorMessage: null,
				jobId: null,
				updatedAt: now
			})
			.where(
				and(
					eq(publishTargets.id, targetId),
					eq(publishTargets.status, 'publishing'),
					eq(publishTargets.attemptCount, claimedGeneration)
				)
			)
			.returning({ id: publishTargets.id });

		await db
			.update(publishAttempts)
			.set({
				finishedAt: new Date(),
				success: true,
				responseSummary: JSON.stringify({
					remotePostId: result.remotePostId,
					visibility: result.visibility,
					segmentIds: result.segmentIds,
					segmentCids: result.segmentCids,
					preempted: published.length === 0
				})
			})
			.where(eq(publishAttempts.id, attemptId));

		if (!published.length) {
			return { status: 'preempted', skipped: true, remotePostId: result.remotePostId };
		}

		// The provider accepted the post: whatever a previous failure claimed,
		// this credential works. Clear a stale `expired`/`error` flag so the
		// account does not stay stuck behind a manual reconnect.
		if (conn.status !== 'active') {
			await setConnectionStatusIfCurrent(db, authSnapshot, 'active', now);
		}

		await refreshDraftStatus(db, target.draftId);
		return { status: 'published', remotePostId: result.remotePostId };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const rejectedSnapshot =
			err instanceof Error && 'sourceConnection' in err
				? (err as Error & { sourceConnection: typeof connections.$inferSelect }).sourceConnection
				: authSnapshot;
		if (isAuthFailure(err, message)) {
			await setConnectionStatusIfCurrent(db, rejectedSnapshot, 'expired', new Date());
		}
		const partial = err instanceof PublishPartialError ? err : null;
		const errorDetail = err instanceof ProviderError ? (err.detail ?? null) : null;
		const providerFailure = classifyProviderError(err);
		// The returned status is what callers report to the UI: `scheduled`
		// means "retrying automatically", `failed` means terminal.
		const uncertain =
			err instanceof YoutubeUploadUncertain ||
			err instanceof InstagramUploadUncertain ||
			(!(err instanceof YoutubeUploadInterrupted) &&
				!(err instanceof InstagramProcessingPending) &&
				providerStarted &&
				(partial !== null ||
					providerFailure.code === 'network' ||
					(providerFailure.status !== undefined && providerFailure.status >= 500) ||
					/^(Provider request timed out|fetch failed)/i.test(message)));
		const nextStatus = await markFailed(
			db,
			targetId,
			target.draftId,
			attemptId,
			message,
			claimedGeneration,
			{
				scheduledFor: target.scheduledFor,
				retryable:
					err instanceof YoutubeUploadInterrupted ||
					err instanceof InstagramProcessingPending ||
					isFailureRetryable(err, message),
				retryAfterMs: err instanceof InstagramProcessingPending ? 60_000 : undefined,
				now,
				partial,
				errorDetail,
				uncertain,
				youtubeUploadStateEnc,
				instagramUploadStateEnc
			}
		);
		return { status: nextStatus, error: message };
	}
}

async function assertApprovedCredentials(
	db: AppDb,
	target: PublishApprovalContext,
	connection: typeof connections.$inferSelect,
	credentials: ConnectionCredentials
) {
	if (!target.approvalRevision) return;
	const snapshot = await approvalSnapshot(db, target.draftId);
	const problem = approvalSnapshotProblem(
		snapshot,
		[connection.id],
		'subset',
		target.approvalRevision
	);
	if (problem || (target.approvalFingerprint && snapshot?.hash !== target.approvalFingerprint)) {
		throw new PublishApprovalError(
			problem ?? 'The draft or its destination changed before publishing'
		);
	}
	if (connection.status === 'disconnected') {
		throw new PublishApprovalError(
			'The approved destination is no longer connected (identity check)'
		);
	}
	const identity = approvedProviderIdentity(snapshot, connection.id);
	if (identity && connectionCredentialIdentity(connection.platform, credentials) !== identity) {
		throw new PublishApprovalError(
			'The approved provider account changed. Review the draft before publishing'
		);
	}
}

export async function persistCredentialsIfCurrent(
	db: AppDb,
	env: AppEnv,
	target: PublishApprovalContext,
	connection: typeof connections.$inferSelect,
	expectedCiphertext: string,
	credentials: ConnectionCredentials,
	reactivate = false
): Promise<{ connection: typeof connections.$inferSelect; credentials: ConnectionCredentials }> {
	await assertApprovedCredentials(db, target, connection, credentials);
	const encrypted = await encryptJson(credentials, env.APP_ENCRYPTION_KEY);
	const saved = await db
		.update(connections)
		.set({
			credentialsEncrypted: encrypted,
			...(reactivate ? { status: 'active' } : {}),
			updatedAt: new Date()
		})
		.where(
			and(
				eq(connections.id, connection.id),
				eq(connections.userId, connection.userId),
				eq(connections.credentialsEncrypted, expectedCiphertext),
				eq(connections.metaJson, connection.metaJson)
			)
		)
		.returning();
	if (saved[0]) return { connection: saved[0], credentials };

	// A reconnect won the compare-and-swap. Never write the stale refresh over
	// it; adopt the current row only when it still matches this approval.
	const latest = await first(
		db.select().from(connections).where(eq(connections.id, connection.id))
	);
	if (!latest)
		throw new Error('The approved destination is no longer connected (reconnect row missing)');
	if (reactivate && latest.status === 'disconnected') {
		throw new Error('The approved destination is no longer connected (account disconnected)');
	}
	const latestCredentials = await decryptJson<ConnectionCredentials>(
		latest.credentialsEncrypted,
		env.APP_ENCRYPTION_KEY
	);
	await assertApprovedCredentials(db, target, latest, latestCredentials);
	return { connection: latest, credentials: latestCredentials };
}

async function setConnectionStatusIfCurrent(
	db: AppDb,
	connection: typeof connections.$inferSelect,
	status: string,
	now: Date
): Promise<boolean> {
	const updated = await db
		.update(connections)
		.set({ status, updatedAt: now })
		.where(
			and(
				eq(connections.id, connection.id),
				eq(connections.userId, connection.userId),
				eq(connections.credentialsEncrypted, connection.credentialsEncrypted),
				eq(connections.metaJson, connection.metaJson),
				eq(connections.status, connection.status),
				eq(connections.updatedAt, connection.updatedAt)
			)
		)
		.returning({ id: connections.id });
	return updated.length > 0;
}

function connectionCredentialIdentity(
	platform: string,
	creds: ConnectionCredentials
): string | null {
	const value =
		platform === 'instagram'
			? creds.instagramUserId
			: platform === 'threads'
				? creds.threadsUserId
				: platform === 'youtube'
					? creds.youtubeChannelId
					: platform === 'linkedin'
						? creds.personUrn
						: platform === 'x'
							? creds.xUserId
							: platform === 'bluesky'
								? creds.did
								: platform === 'mastodon'
									? creds.mastodonAccountId
									: undefined;
	return typeof value === 'string' && value ? value : null;
}

/**
 * Refresh a credential, tolerating a refresh another publish just did.
 *
 * Some platforms rotate the refresh token on every use, so when two publishes
 * of one account refresh at the same moment, the slower one presents a token
 * that has just been replaced and is refused. The winner has already stored the
 * new credentials by then; reading them back and trying once more turns that
 * race into a success instead of an "expired" account. A refusal with nothing
 * newer stored is a real one and propagates.
 */
export async function refreshWithStoredRetry(
	db: AppDb,
	env: AppEnv,
	connection: typeof connections.$inferSelect,
	creds: ConnectionCredentials,
	refresh: (creds: ConnectionCredentials) => Promise<ConnectionCredentials>
): Promise<{
	credentials: ConnectionCredentials;
	sourceConnection: typeof connections.$inferSelect;
}> {
	try {
		return { credentials: await refresh(creds), sourceConnection: connection };
	} catch (err) {
		if (classifyProviderError(err).code !== 'auth') throw err;
		const latest = await first(
			db.select().from(connections).where(eq(connections.id, connection.id))
		);
		if (
			!latest?.credentialsEncrypted ||
			latest.credentialsEncrypted === connection.credentialsEncrypted
		)
			throw err;
		try {
			return {
				credentials: await refresh(
					await decryptJson<ConnectionCredentials>(
						latest.credentialsEncrypted,
						env.APP_ENCRYPTION_KEY
					)
				),
				sourceConnection: latest
			};
		} catch (retryError) {
			if (retryError instanceof Error) {
				Object.defineProperty(retryError, 'sourceConnection', { value: latest });
			}
			throw retryError;
		}
	}
}

async function lastPartialResume(db: AppDb, targetId: string) {
	// Newest-first with a cap: resume only needs the latest summary bearing
	// segment ids, and attempt history grows without bound per target.
	const attempts = await db
		.select()
		.from(publishAttempts)
		.where(eq(publishAttempts.publishTargetId, targetId))
		.orderBy(desc(publishAttempts.startedAt))
		.limit(20);
	for (const attempt of attempts) {
		const summary = parseJson<{
			segmentIds?: string[];
			segmentCids?: string[];
			remoteUrl?: string | null;
			remotePostId?: string;
		}>(attempt.responseSummary, {});
		if (summary.segmentIds?.length) {
			return {
				segmentIds: summary.segmentIds,
				segmentCids: summary.segmentCids,
				remoteUrl: summary.remoteUrl ?? null
			};
		}
	}
	return null;
}

async function lastYoutubeUploadState(
	db: AppDb,
	targetId: string,
	encryptionKey: string
): Promise<YoutubeUploadState | null> {
	const attempts = await db
		.select({ responseSummary: publishAttempts.responseSummary })
		.from(publishAttempts)
		.where(eq(publishAttempts.publishTargetId, targetId))
		.orderBy(desc(publishAttempts.startedAt))
		.limit(20);
	for (const attempt of attempts) {
		const summary = parseJson<{ youtubeUpload?: string }>(attempt.responseSummary, {});
		if (summary.youtubeUpload) {
			return decryptJson<YoutubeUploadState>(summary.youtubeUpload, encryptionKey);
		}
	}
	return null;
}

async function lastInstagramUploadState(
	db: AppDb,
	targetId: string,
	encryptionKey: string
): Promise<InstagramUploadState | null> {
	const attempts = await db
		.select({ responseSummary: publishAttempts.responseSummary })
		.from(publishAttempts)
		.where(eq(publishAttempts.publishTargetId, targetId))
		.orderBy(desc(publishAttempts.startedAt))
		.limit(20);
	for (const attempt of attempts) {
		const summary = parseJson<{ instagramUpload?: string }>(attempt.responseSummary, {});
		if (summary.instagramUpload)
			return decryptJson<InstagramUploadState>(summary.instagramUpload, encryptionKey);
	}
	return null;
}

async function markFailed(
	db: AppDb,
	targetId: string,
	draftId: string,
	attemptId: string | null,
	message: string,
	claimedGeneration: number,
	opts: {
		scheduledFor?: Date | string | null;
		retryable?: boolean;
		now?: Date;
		partial?: PublishPartialError | null;
		errorDetail?: string | null;
		uncertain?: boolean;
		youtubeUploadStateEnc?: string | null;
		instagramUploadStateEnc?: string | null;
		retryAfterMs?: number;
	} = {}
): Promise<'scheduled' | 'failed' | 'published' | 'uncertain'> {
	const now = opts.now ?? new Date();
	const nextStatus = opts.uncertain
		? 'uncertain'
		: claimedGeneration >= MAX_PUBLISH_ATTEMPTS
			? 'failed'
			: statusAfterFailedPublish({
					retryable: Boolean(opts.retryable),
					scheduledFor: opts.scheduledFor ?? null,
					now
				});
	// Backoff for manual failures and past-due schedules; a future schedule
	// keeps its own time. The scheduler tick claims `scheduled` rows once due,
	// so a retryable manual publish retries itself instead of parking.
	let retryAt: Date | undefined;
	if (nextStatus === 'scheduled') {
		const when = opts.scheduledFor
			? opts.scheduledFor instanceof Date
				? opts.scheduledFor.getTime()
				: new Date(opts.scheduledFor).getTime()
			: null;
		if (when == null || Number.isNaN(when) || when <= now.getTime() + 5000) {
			retryAt = new Date(now.getTime() + (opts.retryAfterMs ?? retryDelayMs(claimedGeneration)));
		}
	}
	const failed = await db
		.update(publishTargets)
		.set({
			status: nextStatus,
			errorMessage: message,
			jobId: null,
			...(retryAt ? { scheduledFor: retryAt } : {}),
			updatedAt: now
		})
		.where(
			and(
				eq(publishTargets.id, targetId),
				eq(publishTargets.status, 'publishing'),
				eq(publishTargets.attemptCount, claimedGeneration)
			)
		)
		.returning({ id: publishTargets.id });
	if (attemptId) {
		// errorDetail carries the capped upstream body (codes/subcodes the
		// user-facing message slice cuts off). Resume parsing only reads
		// segment keys, so the extra field is inert there.
		const summary: Record<string, unknown> = {};
		if (opts.partial) {
			summary.segmentIds = opts.partial.segmentIds;
			summary.segmentCids = opts.partial.segmentCids;
			summary.remoteUrl = opts.partial.remoteUrl ?? null;
		}
		if (opts.errorDetail) summary.errorDetail = opts.errorDetail;
		if (opts.youtubeUploadStateEnc) summary.youtubeUpload = opts.youtubeUploadStateEnc;
		if (opts.instagramUploadStateEnc) summary.instagramUpload = opts.instagramUploadStateEnc;
		await db
			.update(publishAttempts)
			.set({
				finishedAt: now,
				success: false,
				error: message,
				responseSummary: Object.keys(summary).length ? JSON.stringify(summary) : null
			})
			.where(eq(publishAttempts.id, attemptId));
	}
	if (!failed.length) {
		// The conditional UPDATE matched nothing: another claim (stale-claim
		// reclaim or a preempting publish) owns the row now. Report what the
		// row actually says instead of a status this attempt never persisted.
		const latest = await first(
			db
				.select({ status: publishTargets.status })
				.from(publishTargets)
				.where(eq(publishTargets.id, targetId))
		);
		return latest?.status === 'published' ||
			latest?.status === 'scheduled' ||
			latest?.status === 'uncertain'
			? latest.status
			: 'failed';
	}
	await refreshDraftStatus(db, draftId);
	return nextStatus;
}

/**
 * Correlated status expression: evaluated by the database at UPDATE time from
 * the target rows as they exist then, so a concurrent publish cannot be
 * clobbered by a stale in-memory snapshot. Shared by the single-draft and
 * bulk refreshers; the CASE mirrors the branch order this replaced.
 */
const DRAFT_STATUS_SQL = sql`(
	SELECT CASE
		WHEN a = 0 THEN 'draft'
		WHEN p = a THEN 'published'
		WHEN s > 0 AND p = 0 AND f = 0 THEN 'scheduled'
		WHEN p > 0 AND (f > 0 OR s > 0) THEN 'partial'
		WHEN f = a THEN 'failed'
		WHEN f > 0 THEN 'partial'
		WHEN s > 0 THEN 'scheduled'
		ELSE 'draft'
	END
	FROM (
		SELECT
			COUNT(CASE WHEN status <> 'cancelled' THEN 1 END) AS a,
			COUNT(CASE WHEN status = 'published' THEN 1 END) AS p,
			COUNT(CASE WHEN status IN ('failed', 'uncertain') THEN 1 END) AS f,
			COUNT(CASE WHEN status IN ('scheduled', 'pending', 'publishing') THEN 1 END) AS s
		FROM publish_targets
		WHERE draft_id = drafts.id
	)
)`;

export async function refreshDraftStatus(db: AppDb, draftId: string) {
	// One atomic statement. The previous read-then-write could interleave when
	// two destinations of the same draft published concurrently (manual
	// per-destination fan-out, queue consumers, or two isolates): the slower
	// writer could persist a status computed before the other target landed.
	// D1/libsql serialize statements, so the last statement always computes
	// from the final target rows.
	await db.run(
		sql`UPDATE drafts SET status = ${DRAFT_STATUS_SQL}, updated_at = ${Date.now()} WHERE id = ${draftId}`
	);
}

/** Keeps the IN(...) list under D1's 100 bound-parameters-per-query limit. */
export const DRAFT_STATUS_CHUNK = 90;

/**
 * Bulk refresh for flows that can touch many drafts at once (a disconnect
 * removes every target on one connection). Same atomic UPDATE, one statement
 * per chunk instead of one per draft — D1's Free plan allows only 50 queries
 * per invocation, so the per-draft loop could exhaust the budget.
 */
export async function refreshDraftStatuses(db: AppDb, draftIds: string[]) {
	const ids = [...new Set(draftIds)];
	for (const chunk of chunkIds(ids, DRAFT_STATUS_CHUNK)) {
		await db.run(
			sql`UPDATE drafts SET status = ${DRAFT_STATUS_SQL}, updated_at = ${Date.now()} WHERE ${inArray(drafts.id, chunk)}`
		);
	}
}

export function isRetryableError(message: string): boolean {
	const lower = message.toLowerCase();
	if (lower.includes('grapheme') || lower.includes('characters on this')) return false;
	if (lower.includes('segment needs') || lower.includes('empty')) return false;
	if (lower.includes('max 4 images') || lower.includes('max 4 photos')) return false;
	if (lower.includes('max 1mb') || lower.includes('max 5mb') || lower.includes('15mb'))
		return false;
	if (lower.includes('x max 280') || lower.includes('max 1 cashtag')) return false;
	// Video while ENABLE_VIDEO_UPLOAD is off: only the operator can change this,
	// so retrying on a backoff wastes the attempt budget and buries the reason.
	if (lower.includes('video uploads are not enabled')) return false;
	if (lower.includes('x video is not supported')) return false;
	if (lower.includes('utf-8 bytes') || lower.includes('max 16mb')) return false;
	// The app's own host allowlist rejected the stored instance (Mastodon:
	// "Instance host not allowed", Bluesky: "PDS host not allowed"). That is
	// a permanent policy refusal — retrying cannot change it.
	if (lower.includes('host not allowed')) return false;
	if (
		lower.includes('linkedin') &&
		(lower.includes('does not support threads') || lower.includes('single post'))
	)
		return false;
	if (lower.includes('threads') && lower.includes('text-only')) return false;
	// Permission-shaped Threads 400s must not burn the scheduler's retry
	// budget: retrying the same credential cannot succeed. Manual retry stays
	// available, and succeeds right after a reconnect.
	if (isThreadsPermissionFailure(lower)) return false;
	// Meta's media crawler hiccups (subcode 2207052) are transient by nature —
	// the same bytes fetched fine seconds later — so they must stay retryable
	// (scheduler backoff for scheduled posts, manual Retry otherwise).
	if (isThreadsMediaFetchFailure(lower)) return true;
	// Other Threads 4xx container/publish failures are client errors — the
	// identical request cannot succeed on a timer. 429 is excluded on
	// purpose: rate limits must stay retryable. Manual retry stays available.
	if (/threads (container|publish) failed \(4(?!29)\d/.test(lower)) return false;
	if (lower.includes('linkedin') && (lower.includes('8mb') || lower.includes('webp'))) return false;
	if (lower.includes('max 5 links')) return false;
	if (lower.includes('credentials require')) return false;
	if (lower.includes('target not found') || lower.includes('target cancelled')) return false;
	if (lower.includes('already scheduled')) return false;
	if (/401|unauthorized|invalid credentials|forbidden|403/.test(lower)) return false;
	return true;
}
