import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { encryptJson, decryptJson } from '$lib/server/crypto';
import { newId } from '$lib/server/db/client';
import { createTestDb, TEST_ENV } from '$lib/server/db/test';
import { connections, drafts, publishTargets, users } from '$lib/server/db/schema';
import { approvalSnapshot, approveDraft } from '$lib/server/draft-approval';
import { persistCredentialsIfCurrent, refreshWithStoredRetry } from '$lib/server/publish';

it('rejects a mismatched approval fingerprint and a reconnect during credential refresh', async () => {
	const { db, close } = await createTestDb();
	try {
		const now = new Date();
		const userId = newId();
		const connectionId = newId();
		await db.insert(users).values({
			id: userId,
			email: `${userId}@localhost`,
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		const oldCiphertext = await encryptJson(
			{ xUserId: 'account-a', accessToken: 'old-token' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		await db.insert(connections).values({
			id: connectionId,
			userId,
			platform: 'x',
			handle: '@owner',
			credentialsEncrypted: oldCiphertext,
			metaJson: JSON.stringify({ xUserId: 'account-a' }),
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		const draftId = newId();
		await db.insert(drafts).values({
			id: draftId,
			userId,
			projectId: 'codevetter',
			selectedConnectionIds: JSON.stringify([connectionId]),
			baseBody: 'approved copy',
			status: 'draft',
			createdAt: now,
			updatedAt: now
		});
		expect(await approveDraft(db, draftId, userId)).toBeTruthy();
		const snapshot = await approvalSnapshot(db, draftId);
		const [staleConnection] = await db
			.select()
			.from(connections)
			.where(eq(connections.id, connectionId));
		await db.insert(publishTargets).values({
			id: newId(),
			draftId,
			connectionId,
			status: 'pending',
			approvalRevision: snapshot!.hash,
			createdAt: now,
			updatedAt: now
		});
		const approval = {
			draftId,
			approvalRevision: snapshot!.hash,
			approvalFingerprint: snapshot!.hash
		};
		const refreshed = { xUserId: 'account-a', accessToken: 'refreshed-token' };
		await expect(
			persistCredentialsIfCurrent(
				db,
				TEST_ENV,
				{ ...approval, approvalFingerprint: 'mismatched-fingerprint' },
				staleConnection,
				oldCiphertext,
				refreshed
			)
		).rejects.toThrow('The draft or its destination changed before publishing');
		const [unchanged] = await db.select().from(connections).where(eq(connections.id, connectionId));
		expect(unchanged.credentialsEncrypted).toBe(oldCiphertext);

		const reconnectCiphertext = await encryptJson(
			{ xUserId: 'account-b', accessToken: 'reconnected-token' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		await db
			.update(connections)
			.set({
				credentialsEncrypted: reconnectCiphertext,
				metaJson: JSON.stringify({ xUserId: 'account-b' }),
				updatedAt: new Date()
			})
			.where(eq(connections.id, connectionId));

		await expect(
			persistCredentialsIfCurrent(db, TEST_ENV, approval, staleConnection, oldCiphertext, refreshed)
		).rejects.toThrow(/approval changed/i);
		const [after] = await db.select().from(connections).where(eq(connections.id, connectionId));
		expect(after.credentialsEncrypted).toBe(reconnectCiphertext);
		expect(await decryptJson(after.credentialsEncrypted, TEST_ENV.APP_ENCRYPTION_KEY)).toEqual({
			xUserId: 'account-b',
			accessToken: 'reconnected-token'
		});
	} finally {
		close();
	}
});

it('returns the newer credential snapshot used after a refresh rotation retry', async () => {
	const { db, close } = await createTestDb();
	try {
		const now = new Date();
		const userId = newId();
		const connectionId = newId();
		const original = await encryptJson(
			{ xUserId: 'account-a', refreshToken: 'old-refresh' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		await db.insert(users).values({
			id: userId,
			email: `${userId}@localhost`,
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		await db.insert(connections).values({
			id: connectionId,
			userId,
			platform: 'x',
			handle: '@owner',
			credentialsEncrypted: original,
			metaJson: JSON.stringify({ xUserId: 'account-a' }),
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
		const [snapshot] = await db.select().from(connections).where(eq(connections.id, connectionId));
		const rotated = await encryptJson(
			{ xUserId: 'account-a', refreshToken: 'current-refresh' },
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		let calls = 0;
		const result = await refreshWithStoredRetry(
			db,
			TEST_ENV,
			snapshot,
			{ xUserId: 'account-a', refreshToken: 'old-refresh' },
			async (credentials) => {
				calls++;
				if (calls === 1) {
					await db
						.update(connections)
						.set({ credentialsEncrypted: rotated, updatedAt: new Date() })
						.where(eq(connections.id, connectionId));
					throw Object.assign(new Error('invalid refresh token'), { status: 401 });
				}
				expect(credentials.refreshToken).toBe('current-refresh');
				return { ...credentials, refreshToken: 'next-refresh', accessToken: 'new-access' };
			}
		);
		expect(result.credentials).toMatchObject({
			refreshToken: 'next-refresh',
			accessToken: 'new-access'
		});
		expect(result.sourceConnection.credentialsEncrypted).toBe(rotated);
	} finally {
		close();
	}
});
