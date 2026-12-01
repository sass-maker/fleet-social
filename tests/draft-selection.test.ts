import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { newId, type AppDb } from '$lib/server/db/client';
import {
	allowsLegacyManualResume,
	approvalSnapshot,
	approvalSnapshots,
	approveDraft,
	approveDraftSnapshot
} from '$lib/server/draft-approval';
import {
	connections,
	draftVariants,
	drafts,
	publishAttempts,
	publishTargets,
	users
} from '$lib/server/db/schema';
import { createTestDb, createTestMedia, TEST_ENV } from '$lib/server/db/test';
import { GET as draftGET, PATCH as draftPATCH } from '../src/routes/api/drafts/[id]/+server';
import { POST as draftsPOST } from '../src/routes/api/drafts/+server';
import { POST as duplicatePOST } from '../src/routes/api/drafts/[id]/duplicate/+server';

import { publishTarget } from '$lib/server/publish';
import { POST as schedulePOST } from '../src/routes/api/drafts/[id]/schedule/+server';
import { GET as scheduleReceiptGET } from '../src/routes/api/drafts/[id]/schedule-receipt/+server';
import { ensureTargets, scheduleApprovedTargetsAtomically } from '$lib/server/publish-plan';
import { currentApproval } from '$lib/server/planner';

describe('draft selected accounts', () => {
	let db: AppDb;
	let close: () => void;
	let userId: string;
	let connA: string;
	let connB: string;
	let maxParams: () => number;
	let resetDbCounters: () => void;
	const media = createTestMedia();

	const localsFor = () => ({
		db,
		env: TEST_ENV,
		media,
		user: {
			id: userId,
			email: 'selection@localhost',
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		}
	});

	async function createDraft(body: Record<string, unknown>) {
		const res = (await draftsPOST({
			request: new Request('http://localhost/api/drafts', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ projectId: 'codevetter', ...body })
			}),
			locals: localsFor()
		} as never)) as Response;
		return {
			res,
			body: (await res.json()) as { draft: { id: string; selectedConnectionIds: unknown } }
		};
	}

	async function patchDraft(id: string, body: Record<string, unknown>) {
		const res = (await draftPATCH({
			params: { id },
			request: new Request(`http://localhost/api/drafts/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			}),
			locals: localsFor()
		} as never)) as Response;
		return res;
	}

	beforeAll(async () => {
		const testDb = await createTestDb();
		({ db, close } = testDb);
		maxParams = testDb.maxParams;
		resetDbCounters = testDb.reset;
		const now = new Date();
		userId = newId();
		await db.insert(users).values({
			id: userId,
			email: 'selection@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		connA = newId();
		connB = newId();
		await db.insert(connections).values([
			{
				id: connA,
				userId,
				platform: 'x',
				handle: '@a',
				credentialsEncrypted: '{}',
				metaJson: JSON.stringify({ xUserId: 'account-a' }),
				status: 'active',
				createdAt: now,
				updatedAt: now
			},
			{
				id: connB,
				userId,
				platform: 'mastodon',
				handle: 'b@test',
				credentialsEncrypted: '{}',
				metaJson: JSON.stringify({ mastodonAccountId: 'mastodon-account-b' }),
				status: 'active',
				createdAt: now,
				updatedAt: now
			}
		]);
	});

	afterAll(() => close());

	it('stores the selection when a draft is created', async () => {
		const { res, body } = await createDraft({
			baseBody: 'hello',
			selectedConnectionIds: [connA, connB, connA]
		});
		expect(res.status).toBe(201);
		expect(body.draft.selectedConnectionIds).toEqual([connA, connB]);
	});

	it('stores an explicit empty selection as [] and omits null', async () => {
		const empty = await createDraft({ baseBody: 'none', selectedConnectionIds: [] });
		expect(empty.body.draft.selectedConnectionIds).toEqual([]);
		const omitted = await createDraft({ baseBody: 'legacy' });
		expect(omitted.body.draft.selectedConnectionIds).toBeNull();
	});

	it('accepts more accounts than one publish may target', async () => {
		// Publish caps destinations at 10, but autosaving a larger selection
		// must not fail: the account list itself can be bigger.
		const { res, body } = await createDraft({
			baseBody: 'many',
			selectedConnectionIds: Array.from({ length: 12 }, (_, i) => `conn-${i}`)
		});
		expect(res.status).toBe(201);
		expect(body.draft.selectedConnectionIds).toHaveLength(12);
	});

	it('rejects malformed or oversized selections without creating a draft', async () => {
		const notArray = await createDraft({ baseBody: 'x', selectedConnectionIds: 'nope' });
		expect(notArray.res.status).toBe(400);
		const mixed = await createDraft({ baseBody: 'x', selectedConnectionIds: [1] });
		expect(mixed.res.status).toBe(400);
		const many = await createDraft({
			baseBody: 'x',
			selectedConnectionIds: Array.from({ length: 51 }, (_, i) => `conn-${i}`)
		});
		expect(many.res.status).toBe(400);
		const rows = await db.select().from(drafts).where(eq(drafts.userId, userId));
		expect(rows.some((r) => r.baseBody === 'x')).toBe(false);
	});

	it('updates the selection on PATCH and leaves it alone when omitted', async () => {
		const { body } = await createDraft({ baseBody: 'patch me', selectedConnectionIds: [connA] });
		const id = body.draft.id;
		await patchDraft(id, { selectedConnectionIds: [connB] });
		let [row] = await db.select().from(drafts).where(eq(drafts.id, id));
		expect(row?.selectedConnectionIds).toBe(JSON.stringify([connB]));
		// Body-only autosave must not clobber the stored selection.
		await patchDraft(id, { baseBody: 'patched' });
		[row] = await db.select().from(drafts).where(eq(drafts.id, id));
		expect(row?.selectedConnectionIds).toBe(JSON.stringify([connB]));
		expect(row?.baseBody).toBe('patched');
	});

	it('returns 400 for an invalid PATCH selection and writes nothing', async () => {
		const { body } = await createDraft({ baseBody: 'before', selectedConnectionIds: [connA] });
		const id = body.draft.id;
		const res = await patchDraft(id, { baseBody: 'after', selectedConnectionIds: 'nope' });
		expect(res.status).toBe(400);
		const [row] = await db.select().from(drafts).where(eq(drafts.id, id));
		expect(row?.baseBody).toBe('before');
		expect(row?.selectedConnectionIds).toBe(JSON.stringify([connA]));
	});

	it('keeps scheduled delivery tied to the requested approval even when a later edit is approved', async () => {
		const { body } = await createDraft({
			baseBody: 'first approved copy',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const original = (await approvalSnapshot(db, id))!.hash;
		const runAt = new Date(Date.now() + 60_000);
		const schedule = (approvalRevision: string | undefined, scopes = ['schedule']) =>
			schedulePOST({
				params: { id },
				request: new Request('https://fleet.example/api/drafts/example/schedule', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						approvalRevision,
						connectionIds: [connA],
						runAt: runAt.toISOString()
					})
				}),
				locals: { ...localsFor(), apiKeyScopes: scopes }
			} as never) as Promise<Response>;

		expect((await schedule('invalid-revision')).status).toBe(400);
		expect((await schedule(original, ['read'])).status).toBe(403);
		expect((await schedule(undefined)).status).toBe(400);
		expect((await schedule(original)).status).toBe(200);
		const [target] = await db.select().from(publishTargets).where(eq(publishTargets.draftId, id));
		expect(target.approvalRevision).toBe(original);

		expect((await patchDraft(id, { baseBody: 'second approved copy' })).status).toBe(200);
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const latest = (await approvalSnapshot(db, id))!.hash;
		expect(latest).not.toBe(original);
		expect((await schedule(original)).status).toBe(409);
		let outboundRequests = 0;
		const result = await publishTarget(db, TEST_ENV, media, target.id, {
			now: runAt,
			fetchImpl: async () => {
				outboundRequests++;
				return new Response(null, { status: 500 });
			}
		});
		expect(result).toMatchObject({ status: 'failed', skipped: true });
		expect(result.error).toContain('approval changed');
		expect(outboundRequests).toBe(0);
		// The manual schedule lane may retain an attempt on the same approval;
		// the strict MCP lane deliberately refuses to reuse any prior delivery.
		expect((await schedule(latest, ['write'])).status).toBe(200);
		const [rescheduled] = await db
			.select()
			.from(publishTargets)
			.where(eq(publishTargets.draftId, id));
		expect(rescheduled).toMatchObject({
			id: target.id,
			status: 'scheduled',
			approvalRevision: latest
		});

		await db.insert(publishAttempts).values({
			id: newId(),
			publishTargetId: target.id,
			startedAt: runAt,
			finishedAt: runAt,
			responseSummary: JSON.stringify({ segmentIds: ['published-segment'], checkpoint: true })
		});
		expect((await schedule(latest, ['write'])).status).toBe(200);
		expect((await patchDraft(id, { baseBody: 'revised after delivery began' })).status).toBe(200);
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const revised = (await approvalSnapshot(db, id))!.hash;
		const refused = await schedule(revised);
		expect(refused.status).toBe(409);
		expect(refused.status).toBe(409);
	});

	it('preserves legacy approval and an unpinned partial delivery for manual scheduling only', async () => {
		const { body } = await createDraft({
			baseBody: 'pre-upgrade approved copy',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		const snapshot = await approvalSnapshot(db, id);
		const legacyRevision = snapshot!.legacyHash;
		await db
			.update(drafts)
			.set({ approvalHash: legacyRevision, approvedAt: new Date() })
			.where(eq(drafts.id, id));
		const now = new Date();
		const staleAttemptAt = new Date(now.getTime() - 60 * 60_000);
		const targetId = newId();
		await db.insert(publishTargets).values({
			id: targetId,
			draftId: id,
			connectionId: connA,
			status: 'scheduled',
			scheduledFor: staleAttemptAt,
			approvalRevision: legacyRevision,
			attemptCount: 1,
			createdAt: staleAttemptAt,
			updatedAt: staleAttemptAt
		});
		const [insertedTarget] = await db
			.select()
			.from(publishTargets)
			.where(eq(publishTargets.id, targetId));
		expect(insertedTarget).toMatchObject({ status: 'scheduled', attemptCount: 1, jobId: null });
		await approveDraft(db, id, userId);
		const reapproved = await db.select().from(drafts).where(eq(drafts.id, id));
		expect(reapproved[0].approvalHash).toBe(legacyRevision);
		const [connection] = await db.select().from(connections).where(eq(connections.id, connA));
		const resumed = await ensureTargets(
			db,
			id,
			[connection],
			'schedule',
			new Date(now.getTime() + 60_000),
			now,
			legacyRevision,
			true
		);
		expect(resumed).toHaveLength(1);
		expect(resumed[0].target.id).toBe(targetId);
		expect(resumed[0].target.approvalRevision).toBe(legacyRevision);
	});

	it('manual resume may pin an unversioned attempt only to the unchanged legacy approval', async () => {
		const { body } = await createDraft({
			baseBody: 'unchanged pre-upgrade copy',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		const before = await approvalSnapshot(db, id);
		const legacyRevision = before!.legacyHash;
		await db
			.update(drafts)
			.set({ approvalHash: legacyRevision, approvedAt: new Date() })
			.where(eq(drafts.id, id));
		const now = new Date();
		const targetId = newId();
		await db.insert(publishTargets).values({
			id: targetId,
			draftId: id,
			connectionId: connA,
			status: 'failed',
			approvalRevision: null,
			attemptCount: 1,
			createdAt: now,
			updatedAt: now
		});
		const review = await approvalSnapshot(db, id);
		expect(allowsLegacyManualResume(review)).toBe(true);
		const [connection] = await db.select().from(connections).where(eq(connections.id, connA));
		const resumed = await ensureTargets(
			db,
			id,
			[connection],
			'schedule',
			new Date(now.getTime() + 60_000),
			now,
			legacyRevision,
			allowsLegacyManualResume(review)
		);
		expect(resumed[0].target).toMatchObject({
			id: targetId,
			status: 'scheduled',
			approvalRevision: legacyRevision,
			attemptCount: 1
		});
	});

	it('chunks aggregate approval destination reads below D1 bind limits', async () => {
		const now = new Date();
		const connectionIds = Array.from({ length: 101 }, () => newId());
		await db.insert(connections).values(
			connectionIds.map((id) => ({
				id,
				userId,
				platform: 'x',
				credentialsEncrypted: '{}',
				metaJson: JSON.stringify({ xUserId: id }),
				status: 'active',
				createdAt: now,
				updatedAt: now
			}))
		);
		const draftIds = [newId(), newId(), newId()];
		const partitions = [
			connectionIds.slice(0, 34),
			connectionIds.slice(34, 68),
			connectionIds.slice(68)
		];
		await db.insert(drafts).values(
			draftIds.map((id, index) => ({
				id,
				userId,
				projectId: 'codevetter',
				selectedConnectionIds: JSON.stringify(partitions[index]),
				baseBody: 'snapshot budget',
				createdAt: now,
				updatedAt: now
			}))
		);
		resetDbCounters();
		const snapshots = await approvalSnapshots(db, draftIds);
		expect(snapshots.size).toBe(3);
		expect(maxParams()).toBeLessThanOrEqual(100);
	});

	it('does not clear a pinned revision when a legacy reuse omits it', async () => {
		const { body } = await createDraft({ baseBody: 'pinned copy', selectedConnectionIds: [connA] });
		const id = body.draft.id;
		await approveDraft(db, id, userId);
		const revision = (await approvalSnapshot(db, id))!.hash;
		const now = new Date();
		const targetId = newId();
		await db.insert(publishTargets).values({
			id: targetId,
			draftId: id,
			connectionId: connA,
			status: 'failed',
			approvalRevision: revision,
			attemptCount: 1,
			createdAt: now,
			updatedAt: new Date(now.getTime() - 60 * 60_000)
		});
		const [connection] = await db.select().from(connections).where(eq(connections.id, connA));
		const reused = await ensureTargets(
			db,
			id,
			[connection],
			'schedule',
			new Date(now.getTime() + 60_000),
			now
		);
		expect(reused[0].target.approvalRevision).toBe(revision);
	});

	it('returns a legacy conflict when scheduling an already-published destination', async () => {
		const { body } = await createDraft({
			baseBody: 'already published',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		await approveDraft(db, id, userId);
		const now = new Date();
		await db.insert(publishTargets).values({
			id: newId(),
			draftId: id,
			connectionId: connA,
			status: 'published',
			remotePostId: 'already-posted',
			attemptCount: 1,
			createdAt: now,
			updatedAt: now
		});
		const response = (await schedulePOST({
			params: { id },
			request: new Request('https://fleet.example/api/drafts/example/schedule', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					connectionIds: [connA],
					runAt: new Date(now.getTime() + 60_000).toISOString()
				})
			}),
			locals: { ...localsFor(), apiKeyScopes: ['write'] }
		} as never)) as Response;
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: 'Already published',
			alreadyPublished: [connA],
			inFlight: []
		});
	});

	it('withholds the schedule receipt when an approved account needs verification', async () => {
		const connectionId = newId();
		const now = new Date();
		await db.insert(connections).values({
			id: connectionId,
			userId,
			platform: 'x',
			handle: '@legacy',
			credentialsEncrypted: '{}',
			metaJson: 'null',
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		const { body } = await createDraft({
			baseBody: 'Legacy account',
			selectedConnectionIds: [connectionId]
		});
		const id = body.draft.id;
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const response = await draftGET({
			params: { id },
			url: new URL(`http://localhost/api/drafts/${id}?view=approval`),
			locals: { ...localsFor(), apiKeyScopes: ['read', 'schedule'] }
		} as never);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			approval: { revision: null, approvedAt: null, destinationIds: [] },
			reason: 'destinations_require_verification'
		});
	});

	it('rejects a second stale strict schedule in the same millisecond', async () => {
		const { body } = await createDraft({
			baseBody: 'Atomic replay',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const snapshot = (await approvalSnapshot(db, id))!;
		const now = new Date(snapshot.approvalVersion);
		const runAt = new Date(now.getTime() + 60_000);
		const input = {
			draftId: id,
			userId,
			conns: snapshot.destinationRows,
			runAt,
			now,
			revision: snapshot.hash,
			draftSelectedConnectionIds: snapshot.draft.selectedConnectionIds!,
			approvalVersion: snapshot.approvalVersion,
			expectedConnections: snapshot.destinationRows
		};
		expect(await scheduleApprovedTargetsAtomically(db, input)).toHaveLength(1);
		await expect(
			scheduleApprovedTargetsAtomically(db, {
				...input,
				runAt: new Date(runAt.getTime() + 60_000)
			})
		).rejects.toMatchObject({ status: 409 });
		const [scheduled] = await db
			.select()
			.from(publishTargets)
			.where(eq(publishTargets.draftId, id));
		expect(scheduled.scheduledFor).toEqual(runAt);
	});

	it('does not partially schedule strict destinations when one row is blocked', async () => {
		const { body } = await createDraft({
			baseBody: 'atomic schedule',
			selectedConnectionIds: [connA, connB]
		});
		const id = body.draft.id;
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const snapshot = await approvalSnapshot(db, id);
		const now = new Date();
		await db.insert(publishTargets).values({
			id: newId(),
			draftId: id,
			connectionId: connB,
			status: 'published',
			remotePostId: 'remote-post',
			attemptCount: 1,
			createdAt: now,
			updatedAt: now
		});
		const conns = await db.select().from(connections).where(eq(connections.userId, userId));
		await expect(
			scheduleApprovedTargetsAtomically(db, {
				draftId: id,
				userId,
				conns: conns.filter((connection) => [connA, connB].includes(connection.id)),
				runAt: new Date(now.getTime() + 60_000),
				now,
				revision: snapshot!.hash,
				draftSelectedConnectionIds: JSON.stringify([connA, connB]),
				approvalVersion: snapshot!.approvalVersion,
				expectedConnections: snapshot!.destinationRows
			})
		).rejects.toMatchObject({ status: 409 });
		const rows = await db.select().from(publishTargets).where(eq(publishTargets.draftId, id));
		expect(rows).toHaveLength(1);
		expect(rows[0].connectionId).toBe(connB);
	});

	it('rejects duplicate canonical provider accounts in a strict approved selection', async () => {
		const now = new Date();
		const duplicateId = newId();
		await db.insert(connections).values({
			id: duplicateId,
			userId,
			platform: 'x',
			handle: '@different-handle',
			credentialsEncrypted: '{}',
			metaJson: JSON.stringify({ xUserId: 'same-canonical-account' }),
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		await db
			.update(connections)
			.set({ metaJson: JSON.stringify({ xUserId: 'same-canonical-account' }) })
			.where(eq(connections.id, connA));
		const { body } = await createDraft({
			baseBody: 'duplicate account',
			selectedConnectionIds: [connA, duplicateId]
		});
		const id = body.draft.id;
		await approveDraft(db, id, userId);
		const snapshot = await approvalSnapshot(db, id);
		const connectionsForApproval = snapshot!.destinationRows;
		await expect(
			scheduleApprovedTargetsAtomically(db, {
				draftId: id,
				userId,
				conns: connectionsForApproval,
				runAt: new Date(now.getTime() + 60_000),
				now,
				revision: snapshot!.hash,
				draftSelectedConnectionIds: snapshot!.draft.selectedConnectionIds ?? '',
				approvalVersion: snapshot!.approvalVersion,
				expectedConnections: connectionsForApproval
			})
		).rejects.toMatchObject({ status: 409 });
		expect(
			await db.select().from(publishTargets).where(eq(publishTargets.draftId, id))
		).toHaveLength(0);
	});

	it('rejects legacy destinations without an authoritative provider ID in the strict lane', async () => {
		const now = new Date();
		const legacyMastodonId = newId();
		await db.insert(connections).values({
			id: legacyMastodonId,
			userId,
			platform: 'mastodon',
			handle: 'b@test',
			instanceUrl: 'https://mastodon.test',
			credentialsEncrypted: '{}',
			metaJson: '{}',
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		await db
			.update(connections)
			.set({ instanceUrl: 'https://mastodon.test' })
			.where(eq(connections.id, connB));
		const { body } = await createDraft({
			baseBody: 'mixed legacy account',
			selectedConnectionIds: [connB, legacyMastodonId]
		});
		await approveDraft(db, body.draft.id, userId);
		const snapshot = await approvalSnapshot(db, body.draft.id);
		await expect(
			scheduleApprovedTargetsAtomically(db, {
				draftId: body.draft.id,
				userId,
				conns: snapshot!.destinationRows,
				runAt: new Date(now.getTime() + 60_000),
				now,
				revision: snapshot!.hash,
				draftSelectedConnectionIds: snapshot!.draft.selectedConnectionIds ?? '',
				approvalVersion: snapshot!.approvalVersion,
				expectedConnections: snapshot!.destinationRows
			})
		).rejects.toMatchObject({ status: 409 });
		expect(
			await db.select().from(publishTargets).where(eq(publishTargets.draftId, body.draft.id))
		).toEqual([]);
	});

	it('rolls strict targets back when the atomic draft status write fails', async () => {
		const { body } = await createDraft({
			baseBody: 'atomic write',
			selectedConnectionIds: [connA]
		});
		await approveDraft(db, body.draft.id, userId);
		const snapshot = await approvalSnapshot(db, body.draft.id);
		const now = new Date();
		await db.run(
			sql.raw(`CREATE TRIGGER fail_strict_schedule_status BEFORE UPDATE OF status ON drafts
			WHEN NEW.id = '${body.draft.id}' AND NEW.status = 'scheduled'
			BEGIN SELECT RAISE(ABORT, 'injected status write failure'); END`)
		);
		try {
			await expect(
				scheduleApprovedTargetsAtomically(db, {
					draftId: body.draft.id,
					userId,
					conns: snapshot!.destinationRows,
					runAt: new Date(now.getTime() + 60_000),
					now,
					revision: snapshot!.hash,
					draftSelectedConnectionIds: snapshot!.draft.selectedConnectionIds ?? '',
					approvalVersion: snapshot!.approvalVersion,
					expectedConnections: snapshot!.destinationRows
				})
			).rejects.toThrow(/injected status write failure/);
		} finally {
			await db.run(sql.raw('DROP TRIGGER fail_strict_schedule_status'));
		}
		expect(
			await db.select().from(publishTargets).where(eq(publishTargets.draftId, body.draft.id))
		).toEqual([]);
	});

	it('rejects a strict schedule when a destination changes after the approval snapshot', async () => {
		const { body } = await createDraft({
			baseBody: 'identity-bound',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		await approveDraft(db, id, userId);
		const snapshot = await approvalSnapshot(db, id);
		const now = new Date();
		await db
			.update(connections)
			.set({ metaJson: JSON.stringify({ xUserId: 'different-provider-account' }) })
			.where(eq(connections.id, connA));
		const currentConns = await db.select().from(connections).where(eq(connections.id, connA));
		await expect(
			scheduleApprovedTargetsAtomically(db, {
				draftId: id,
				userId,
				conns: currentConns,
				runAt: new Date(now.getTime() + 60_000),
				now,
				revision: snapshot!.hash,
				draftSelectedConnectionIds: snapshot!.draft.selectedConnectionIds ?? '',
				approvalVersion: snapshot!.approvalVersion,
				expectedConnections: snapshot!.destinationRows
			})
		).rejects.toMatchObject({ status: 409 });
		expect(
			await db.select().from(publishTargets).where(eq(publishTargets.draftId, id))
		).toHaveLength(0);
	});

	it('rejects a strict schedule when variant content changes after approval', async () => {
		const { body } = await createDraft({
			baseBody: 'variant-bound',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		const variantId = newId();
		await db.insert(draftVariants).values({
			id: variantId,
			draftId: id,
			platform: 'x',
			body: 'reviewed variant',
			optionsJson: '{}',
			createdAt: new Date(),
			updatedAt: new Date()
		});
		await approveDraft(db, id, userId);
		const snapshot = await approvalSnapshot(db, id);
		await db
			.update(draftVariants)
			.set({ body: 'edited variant' })
			.where(eq(draftVariants.id, variantId));
		const now = new Date();
		const currentConns = await db.select().from(connections).where(eq(connections.id, connA));
		await expect(
			scheduleApprovedTargetsAtomically(db, {
				draftId: id,
				userId,
				conns: currentConns,
				runAt: new Date(now.getTime() + 60_000),
				now,
				revision: snapshot!.hash,
				draftSelectedConnectionIds: snapshot!.draft.selectedConnectionIds ?? '',
				approvalVersion: snapshot!.approvalVersion,
				expectedConnections: snapshot!.destinationRows
			})
		).rejects.toMatchObject({ status: 409 });
		expect(
			await db.select().from(publishTargets).where(eq(publishTargets.draftId, id))
		).toHaveLength(0);
	});

	it('invalidates an approval when a connection id is reused for another provider account', async () => {
		await db
			.update(connections)
			.set({ metaJson: JSON.stringify({ xUserId: 'account-a' }) })
			.where(eq(connections.id, connA));
		const { body } = await createDraft({
			baseBody: 'identity checked',
			selectedConnectionIds: [connA]
		});
		const id = body.draft.id;
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const revision = (await approvalSnapshot(db, id))!.hash;
		const runAt = new Date(Date.now() + 60_000);
		const scheduled = (await schedulePOST({
			params: { id },
			request: new Request('https://fleet.example/api/drafts/example/schedule', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					approvalRevision: revision,
					connectionIds: [connA],
					runAt: runAt.toISOString()
				})
			}),
			locals: { ...localsFor(), apiKeyScopes: ['schedule'] }
		} as never)) as Response;
		expect(scheduled.status).toBe(200);
		const [target] = await db.select().from(publishTargets).where(eq(publishTargets.draftId, id));
		await db
			.update(connections)
			.set({ metaJson: JSON.stringify({ xUserId: 'account-b' }) })
			.where(eq(connections.id, connA));
		let outboundRequests = 0;
		const result = await publishTarget(db, TEST_ENV, media, target.id, {
			now: runAt,
			fetchImpl: async () => {
				outboundRequests++;
				return new Response(null, { status: 500 });
			}
		});
		expect(result).toMatchObject({ status: 'failed', skipped: true });
		expect(result.error).toContain('approval changed');
		expect(outboundRequests).toBe(0);
	});

	it('exposes a current approval revision only to a scoped reader of the draft', async () => {
		const { body } = await createDraft({ baseBody: 'review me', selectedConnectionIds: [connA] });
		const id = body.draft.id;
		const readApproval = (scopes: string[], owner = userId) => {
			const locals = localsFor();
			return draftGET({
				params: { id },
				url: new URL('https://fleet.example/api/drafts/example?view=approval'),
				locals: { ...locals, user: { ...locals.user, id: owner }, apiKeyScopes: scopes }
			} as never) as Promise<Response>;
		};

		const before = await readApproval(['read']);
		expect((await before.json()).approval).toEqual({
			revision: null,
			approvedAt: null,
			destinationIds: []
		});
		await approveDraft(db, id, userId);
		const approved = await readApproval(['read']);
		const approvedBody = await approved.json();
		expect(approvedBody).not.toHaveProperty('draft');
		const { approval } = approvedBody;
		expect(approval.revision).toMatch(/^[a-f0-9]{64}$/);
		expect(approval.approvedAt).toBeTruthy();
		expect(approval.destinationIds).toEqual([connA]);
		expect(await (await readApproval(['schedule'])).json()).toEqual(approvedBody);
		const snapshot = await approvalSnapshot(db, id);
		await db.update(drafts).set({ approvalHash: snapshot!.legacyHash }).where(eq(drafts.id, id));
		expect(await currentApproval(db, id)).toBe(true);
		expect((await (await readApproval(['read'])).json()).approval.revision).toBe(
			snapshot!.legacyHash
		);
		expect(await (await readApproval(['schedule'])).json()).toMatchObject({
			approval: { revision: null, destinationIds: [] },
			reason: 'legacy_approval_requires_review'
		});
		expect(
			(
				await draftGET({
					params: { id },
					url: new URL('https://fleet.example/api/drafts/example'),
					locals: { ...localsFor(), apiKeyScopes: ['schedule'] }
				} as never)
			).status
		).toBe(403);
		expect((await readApproval(['intake'])).status).toBe(403);
		expect((await readApproval(['read'], 'another-owner')).status).toBe(404);

		await db.update(connections).set({ status: 'disconnected' }).where(eq(connections.id, connA));
		try {
			const disconnected = await readApproval(['read']);
			expect((await disconnected.json()).approval.revision).toBeNull();
		} finally {
			await db.update(connections).set({ status: 'active' }).where(eq(connections.id, connA));
		}

		await patchDraft(id, { baseBody: 'changed after review' });
		const edited = await readApproval(['read']);
		expect((await edited.json()).approval.revision).toBeNull();
	});

	it('reads schedule status only for the current exact approved revision', async () => {
		const { body } = await createDraft({
			baseBody: 'receipt copy',
			selectedConnectionIds: [connA, connB]
		});
		const id = body.draft.id;
		expect(await approveDraft(db, id, userId)).toBeTruthy();
		const revision = (await approvalSnapshot(db, id))!.hash;
		const readReceipt = (query: string, scopes = ['schedule'], owner = userId, method = 'GET') => {
			const url = new URL(`https://fleet.example/api/drafts/example/schedule-receipt?${query}`);
			const locals = localsFor();
			return scheduleReceiptGET({
				params: { id },
				url,
				request: new Request(url, { method }),
				locals: { ...locals, user: { ...locals.user, id: owner }, apiKeyScopes: scopes }
			} as never) as Promise<Response>;
		};
		const receiptStatus = async (
			query: string,
			scopes = ['schedule'],
			owner = userId,
			method = 'GET'
		) => {
			const response = await readReceipt(query, scopes, owner, method);
			return response.status;
		};

		const revisionQuery = `approvalRevision=${revision}`;
		const empty = await readReceipt(revisionQuery);
		expect(await empty.json()).toEqual({
			receipt: {
				approvalRevision: revision,
				targets: [
					...[connA, connB].sort().map((connectionId) => ({
						connectionId,
						status: 'not_scheduled',
						scheduledFor: null
					}))
				]
			}
		});
		expect(await receiptStatus(`${revisionQuery}&debug=1`)).toBe(400);
		expect(await receiptStatus(revisionQuery, ['schedule'], userId, 'HEAD')).toBe(405);
		expect(await receiptStatus(`${revisionQuery}&${revisionQuery}`)).toBe(400);
		expect(await receiptStatus(revisionQuery, ['read'])).toBe(403);
		expect(await receiptStatus(revisionQuery, ['write'])).toBe(403);
		expect(await receiptStatus(revisionQuery, ['schedule'], 'another-owner')).toBe(404);
		expect(await receiptStatus(`approvalRevision=${'0'.repeat(64)}`)).toBe(409);

		const runAt = new Date(Date.now() + 60_000);
		const partialSchedule = (await schedulePOST({
			params: { id },
			request: new Request('https://fleet.example/api/drafts/example/schedule', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					approvalRevision: revision,
					connectionIds: [connA],
					runAt: runAt.toISOString()
				})
			}),
			locals: { ...localsFor(), apiKeyScopes: ['schedule'] }
		} as never)) as Response;
		expect(partialSchedule.status).toBe(409);

		const scheduled = (await schedulePOST({
			params: { id },
			request: new Request('https://fleet.example/api/drafts/example/schedule', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					approvalRevision: revision,
					connectionIds: [connA, connB],
					runAt: runAt.toISOString()
				})
			}),
			locals: { ...localsFor(), apiKeyScopes: ['schedule'] }
		} as never)) as Response;
		expect(scheduled.status).toBe(200);
		const receipt = await readReceipt(`approvalRevision=${revision}`);
		expect(receipt.headers.get('Cache-Control')).toBe('private, no-store');
		const receiptBody = await receipt.json();
		expect(receiptBody.receipt.targets).toEqual(
			[connA, connB].sort().map((connectionId) => ({
				connectionId,
				status: 'scheduled',
				scheduledFor: runAt.toISOString()
			}))
		);
		expect(receiptBody).not.toHaveProperty('draft');
		expect(receiptBody).not.toHaveProperty('providerError');

		await db
			.update(publishTargets)
			.set({ status: 'unrecognized' as never, scheduledFor: null })
			.where(and(eq(publishTargets.draftId, id), eq(publishTargets.connectionId, connB)));
		const unusualState = await readReceipt(`approvalRevision=${revision}`);
		expect(unusualState.status).toBe(200);
		expect((await unusualState.json()).receipt.targets).toContainEqual({
			connectionId: connB,
			status: 'unknown',
			scheduledFor: null
		});

		await db
			.update(publishTargets)
			.set({ status: 'scheduled', scheduledFor: runAt })
			.where(and(eq(publishTargets.draftId, id), eq(publishTargets.connectionId, connB)));
		await db
			.update(publishTargets)
			.set({ approvalRevision: '0'.repeat(64) })
			.where(and(eq(publishTargets.draftId, id), eq(publishTargets.connectionId, connB)));
		expect((await readReceipt(`approvalRevision=${revision}`)).status).toBe(409);
		await db
			.update(publishTargets)
			.set({ approvalRevision: revision })
			.where(and(eq(publishTargets.draftId, id), eq(publishTargets.connectionId, connB)));
		await db
			.delete(publishTargets)
			.where(and(eq(publishTargets.draftId, id), eq(publishTargets.connectionId, connB)));
		expect((await readReceipt(`approvalRevision=${revision}`)).status).toBe(409);
		await patchDraft(id, { baseBody: 'new content' });
		expect((await readReceipt(`approvalRevision=${revision}`)).status).toBe(409);
	});

	it('does not approve a stale variant snapshot when the child changes before the approval write', async () => {
		const { body } = await createDraft({ baseBody: 'review me', selectedConnectionIds: [connA] });
		const id = body.draft.id;
		await db.insert(draftVariants).values({
			id: newId(),
			draftId: id,
			platform: 'x',
			body: 'approved copy',
			optionsJson: '{}',
			createdAt: new Date(),
			updatedAt: new Date()
		});
		const reviewed = await approvalSnapshot(db, id);
		const snapshotVersion = reviewed!.approvalVersion;
		await db
			.update(draftVariants)
			.set({ body: 'changed after review' })
			.where(eq(draftVariants.draftId, id));
		expect(await approveDraftSnapshot(db, id, userId, reviewed)).toBeNull();
		const current = await approvalSnapshot(db, id);
		expect(current?.draft.approvedAt).toBeNull();
		expect(current?.approvalVersion).toBeGreaterThan(snapshotVersion);
	});

	it('exposes the selection on GET and copies it on duplicate', async () => {
		const { body } = await createDraft({ baseBody: 'clone me', selectedConnectionIds: [connA] });
		const id = body.draft.id;
		const getRes = (await draftGET({
			params: { id },
			url: new URL('https://fleet.example/api/drafts/example'),
			locals: localsFor()
		} as never)) as Response;
		const getBody = (await getRes.json()) as { draft: { selectedConnectionIds: unknown } };
		expect(getBody.draft.selectedConnectionIds).toEqual([connA]);

		const dupRes = (await duplicatePOST({
			params: { id },
			locals: localsFor()
		} as never)) as Response;
		expect(dupRes.status).toBe(201);
		const dupBody = (await dupRes.json()) as { draft: { selectedConnectionIds: unknown } };
		expect(dupBody.draft.selectedConnectionIds).toEqual([connA]);
	});
});

describe('draft field validation', () => {
	let db: AppDb;
	let close: () => void;
	let userId: string;
	let draftId: string;

	async function seed() {
		({ db, close } = await createTestDb());
		const now = new Date();
		userId = newId();
		await db.insert(users).values({
			id: userId,
			email: 'fields@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		draftId = newId();
		await db.insert(drafts).values({
			id: draftId,
			userId,
			title: 'kept',
			baseBody: 'original body',
			status: 'draft',
			createdAt: now,
			updatedAt: now
		});
	}

	const localsFor = () => ({
		db,
		media: createTestMedia(),
		user: {
			id: userId,
			email: 'fields@localhost',
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		}
	});

	function patch(body: string, contentType = 'application/json') {
		return draftPATCH({
			params: { id: draftId },
			request: new Request(`http://localhost/api/drafts/${draftId}`, {
				method: 'PATCH',
				headers: { 'Content-Type': contentType },
				body
			}),
			locals: localsFor()
		} as never) as Promise<Response>;
	}

	it('answers malformed JSON with 400, not 500', async () => {
		await seed();
		const res = await patch('{"baseBody": ');
		expect(res.status).toBe(400);
		const [row] = await db.select().from(drafts).where(eq(drafts.id, draftId));
		expect(row.baseBody).toBe('original body');
		close();
	});

	it('rejects a non-string field instead of binding it to the driver', async () => {
		await seed();
		const res = await patch(JSON.stringify({ title: { evil: true } }));
		expect(res.status).toBe(400);
		const [row] = await db.select().from(drafts).where(eq(drafts.id, draftId));
		expect(row.title).toBe('kept');
		close();
	});

	it('rejects an unbounded body and keeps the stored copy', async () => {
		await seed();
		const res = await patch(JSON.stringify({ baseBody: 'x'.repeat(100_001) }));
		expect(res.status).toBe(400);
		const [row] = await db.select().from(drafts).where(eq(drafts.id, draftId));
		expect(row.baseBody).toBe('original body');
		close();
	});

	it('requires a Fleet project and rejects malformed JSON', async () => {
		await seed();
		const post = (body?: string) =>
			draftsPOST({
				request: new Request('http://localhost/api/drafts', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					...(body === undefined ? {} : { body })
				}),
				locals: localsFor()
			} as never) as Promise<Response>;

		expect((await post()).status).toBe(400);
		expect((await post('{}')).status).toBe(400);
		expect((await post('{"projectId":"codevetter"}')).status).toBe(201);
		expect((await post('{"baseBody":')).status).toBe(400);
	});

	it('still accepts a normal patch', async () => {
		await seed();
		const res = await patch(JSON.stringify({ title: '  new title  ', baseBody: 'fresh' }));
		expect(res.status).toBe(200);
		const [row] = await db.select().from(drafts).where(eq(drafts.id, draftId));
		expect(row.title).toBe('new title');
		expect(row.baseBody).toBe('fresh');
		close();
	});
});
