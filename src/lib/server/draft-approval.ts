import { and, eq, exists, gt, inArray, or } from 'drizzle-orm';
import { isFleetProjectId } from '$lib/domain/fleet-projects';
import { batchQueries, chunkIds, first, type AppDb } from './db/client';
import {
	connections,
	draftMedia,
	drafts,
	draftVariants,
	publishAttempts,
	publishTargets
} from './db/schema';

function selectedIds(raw: string | null): string[] {
	try {
		const value: unknown = JSON.parse(raw ?? 'null');
		return Array.isArray(value) && value.every((id) => typeof id === 'string')
			? [...new Set(value)].sort()
			: [];
	} catch {
		return [];
	}
}

function sameIds(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}

export async function approvalSnapshot(db: AppDb, draftId: string) {
	const draft = await first(db.select().from(drafts).where(eq(drafts.id, draftId)));
	if (!draft || !isFleetProjectId(draft.projectId)) return null;
	const destinations = selectedIds(draft.selectedConnectionIds);
	if (!destinations.length) return null;
	const [variants, media, destinationRows] = await Promise.all([
		db.select().from(draftVariants).where(eq(draftVariants.draftId, draftId)),
		db.select().from(draftMedia).where(eq(draftMedia.draftId, draftId)),
		db.select().from(connections).where(inArray(connections.id, destinations))
	]);
	return buildApprovalSnapshot(draft, variants, media, destinationRows);
}

export async function approvalSnapshots(db: AppDb, draftIds: string[]) {
	const ids = [...new Set(draftIds)];
	if (!ids.length) return new Map<string, Awaited<ReturnType<typeof approvalSnapshot>>>();
	const [draftRows, variants, media] = (await batchQueries(db, [
		db.select().from(drafts).where(inArray(drafts.id, ids)),
		db.select().from(draftVariants).where(inArray(draftVariants.draftId, ids)),
		db.select().from(draftMedia).where(inArray(draftMedia.draftId, ids))
	])) as [
		(typeof drafts.$inferSelect)[],
		(typeof draftVariants.$inferSelect)[],
		(typeof draftMedia.$inferSelect)[]
	];
	const connectionsById = new Map<string, typeof connections.$inferSelect>();
	const destinationIds = [
		...new Set(draftRows.flatMap((draft) => selectedIds(draft.selectedConnectionIds)))
	];
	if (destinationIds.length) {
		const rows = [];
		for (const chunk of chunkIds(destinationIds)) {
			rows.push(...(await db.select().from(connections).where(inArray(connections.id, chunk))));
		}
		for (const row of rows) connectionsById.set(row.id, row);
	}
	const byDraft = new Map<string, Awaited<ReturnType<typeof approvalSnapshot>>>();
	for (const draft of draftRows) {
		const selected = selectedIds(draft.selectedConnectionIds);
		if (!isFleetProjectId(draft.projectId) || !selected.length) {
			byDraft.set(draft.id, null);
			continue;
		}
		byDraft.set(
			draft.id,
			await buildApprovalSnapshot(
				draft,
				variants.filter((row) => row.draftId === draft.id),
				media.filter((row) => row.draftId === draft.id),
				selected.flatMap((id) => {
					const row = connectionsById.get(id);
					return row ? [row] : [];
				})
			)
		);
	}
	return byDraft;
}

async function buildApprovalSnapshot(
	draft: typeof drafts.$inferSelect,
	variants: (typeof draftVariants.$inferSelect)[],
	media: (typeof draftMedia.$inferSelect)[],
	destinationRows: (typeof connections.$inferSelect)[]
) {
	const destinations = selectedIds(draft.selectedConnectionIds);
	const destinationIdentities = destinationRows
		.map((connection) => {
			const meta = parseConnectionMeta(connection.metaJson);
			const providerId =
				meta.instagramUserId ??
				meta.threadsUserId ??
				meta.youtubeChannelId ??
				meta.personUrn ??
				meta.xUserId ??
				meta.did ??
				meta.mastodonAccountId;
			return {
				id: connection.id,
				platform: connection.platform,
				identity: providerId
					? { providerId }
					: {
							// Existing rows without a provider id retain the identity
							// boundary available when the approval was made.
							instanceUrl: connection.instanceUrl,
							handle: connection.handle
						}
			};
		})
		.sort((a, b) => a.id.localeCompare(b.id));
	const commonPayload = {
		projectId: draft.projectId,
		title: draft.title,
		body: draft.baseBody,
		destinations,
		variants: variants
			.map((variant) => ({
				platform: variant.platform,
				body: variant.body,
				options: variant.optionsJson
			}))
			.sort((a, b) => a.platform.localeCompare(b.platform)),
		media: media
			.map((item) => ({
				key: item.storageKey,
				mime: item.mime,
				size: item.size,
				altText: item.altText,
				order: item.sortOrder,
				segment: item.segmentIndex
			}))
			.sort((a, b) => a.segment - b.segment || a.order - b.order || a.key.localeCompare(b.key))
	};
	const [legacyHash, hash] = await Promise.all([
		digest(commonPayload),
		digest({ ...commonPayload, destinationIdentities })
	]);
	return {
		draft,
		approvalVersion: draft.updatedAt.getTime(),
		destinations,
		destinationIdentities,
		destinationRows,
		hash,
		legacyHash,
		variants,
		media
	};
}

async function digest(payload: unknown): Promise<string> {
	const bytes = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(JSON.stringify(payload))
	);
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parseConnectionMeta(raw: string | null): Record<string, string | undefined> {
	try {
		const value: unknown = JSON.parse(raw ?? '{}');
		return value && typeof value === 'object' ? (value as Record<string, string | undefined>) : {};
	} catch {
		return {};
	}
}

export function approvedRevision(
	snapshot: Awaited<ReturnType<typeof approvalSnapshot>>
): string | null {
	if (!snapshot?.draft.approvedAt) return null;
	return snapshot.draft.approvalHash === snapshot.hash ||
		snapshot.draft.approvalHash === snapshot.legacyHash
		? snapshot.draft.approvalHash
		: null;
}

export async function recordedDeliveryAttempts(
	db: AppDb,
	target: { id: string; attemptCount: number }
): Promise<boolean> {
	if (target.attemptCount > 0) return true;
	return Boolean(
		await first(
			db
				.select({ id: publishAttempts.id })
				.from(publishAttempts)
				.where(eq(publishAttempts.publishTargetId, target.id))
		)
	);
}

export function manualResumeRevision(
	snapshot: Awaited<ReturnType<typeof approvalSnapshot>>,
	target: { approvalRevision: string | null },
	hasAttempts: boolean
): { revision: string | null; error: string | null } {
	const revision = approvedRevision(snapshot);
	if (!revision)
		return { revision: null, error: 'Review and approve this saved draft before publishing' };
	if (target.approvalRevision && target.approvalRevision !== revision) {
		return {
			revision: null,
			error: 'The draft approval changed. Review and reconcile this delivery before retrying'
		};
	}
	if (
		!target.approvalRevision &&
		hasAttempts &&
		snapshot &&
		(snapshot.draft.approvalHash !== snapshot.legacyHash || revision !== snapshot.legacyHash)
	) {
		return {
			revision: null,
			error:
				'This delivery has unpinned attempts. Reconcile it in Posts before retrying or rescheduling'
		};
	}
	return { revision, error: null };
}

export function identityBoundRevision(
	snapshot: Awaited<ReturnType<typeof approvalSnapshot>>
): string | null {
	return snapshot?.draft.approvedAt && snapshot.draft.approvalHash === snapshot.hash
		? snapshot.hash
		: null;
}

export function allowsLegacyManualResume(
	snapshot: Awaited<ReturnType<typeof approvalSnapshot>>
): boolean {
	return Boolean(snapshot && snapshot.draft.approvalHash === snapshot.legacyHash);
}

export async function approvalProblem(
	db: AppDb,
	draftId: string,
	connectionIds: string[],
	mode: 'exact' | 'subset' = 'exact',
	expectedRevision?: string | null
): Promise<string | null> {
	const snapshot = await approvalSnapshot(db, draftId);
	return approvalSnapshotProblem(snapshot, connectionIds, mode, expectedRevision);
}

export function approvalSnapshotProblem(
	snapshot: Awaited<ReturnType<typeof approvalSnapshot>>,
	connectionIds: string[],
	mode: 'exact' | 'subset',
	expectedRevision?: string | null
): string | null {
	if (!snapshot) return 'Choose a Fleet project and at least one destination before approval';
	const revision = approvedRevision(snapshot);
	if (expectedRevision && revision !== expectedRevision) {
		return 'The draft approval changed. Review the draft before scheduling it again';
	}
	if (!revision) return 'Review and approve this saved draft before publishing';
	const requested = [...new Set(connectionIds)].sort();
	if (
		(mode === 'exact' && !sameIds(requested, snapshot.destinations)) ||
		(mode === 'subset' && requested.some((id) => !snapshot.destinations.includes(id)))
	) {
		return 'Destinations changed since approval';
	}
	return null;
}

export function approvedProviderIdentity(
	snapshot: Awaited<ReturnType<typeof approvalSnapshot>>,
	connectionId: string
): string | null {
	const identity = snapshot?.destinationIdentities.find(
		(item) => item.id === connectionId
	)?.identity;
	return (identity && 'providerId' in identity ? identity.providerId : null) ?? null;
}

export async function approvalDestinationsAreActive(
	db: AppDb,
	userId: string,
	destinationIds: string[]
): Promise<boolean> {
	const active = await db
		.select({ id: connections.id })
		.from(connections)
		.where(
			and(
				eq(connections.userId, userId),
				eq(connections.status, 'active'),
				inArray(connections.id, destinationIds)
			)
		);
	return active.length === destinationIds.length;
}

export async function approveDraft(db: AppDb, draftId: string, userId: string) {
	const snapshot = await approvalSnapshot(db, draftId);
	return approveDraftSnapshot(db, draftId, userId, snapshot);
}

export async function approveDraftSnapshot(
	db: AppDb,
	draftId: string,
	userId: string,
	snapshot: Awaited<ReturnType<typeof approvalSnapshot>>
) {
	if (!snapshot || snapshot.draft.userId !== userId) return null;
	if (!(await approvalDestinationsAreActive(db, userId, snapshot.destinations))) return null;
	const legacyCheckpoint =
		snapshot.draft.approvalHash === snapshot.legacyHash
			? await first(
					db
						.select({ id: publishTargets.id })
						.from(publishTargets)
						.where(
							and(
								eq(publishTargets.draftId, draftId),
								eq(publishTargets.approvalRevision, snapshot.legacyHash),
								or(
									gt(publishTargets.attemptCount, 0),
									exists(
										db
											.select({ id: publishAttempts.id })
											.from(publishAttempts)
											.where(eq(publishAttempts.publishTargetId, publishTargets.id))
									)
								)
							)
						)
				)
			: null;
	const approvedAt = new Date();
	const updated = await db
		.update(drafts)
		.set({ approvalHash: legacyCheckpoint ? snapshot.legacyHash : snapshot.hash, approvedAt })
		.where(
			and(
				eq(drafts.id, draftId),
				eq(drafts.userId, userId),
				eq(drafts.updatedAt, new Date(snapshot.approvalVersion))
			)
		)
		.returning({ id: drafts.id });
	return updated.length ? approvedAt : null;
}
