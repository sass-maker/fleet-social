import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { encryptJson, decryptJson } from '$lib/server/crypto';
import { newId } from '$lib/server/db/client';
import { createTestDb, TEST_ENV } from '$lib/server/db/test';
import { connections, drafts, publishTargets, users } from '$lib/server/db/schema';
import { approvalSnapshot, approveDraft } from '$lib/server/draft-approval';
import { persistCredentialsIfCurrent } from '$lib/server/publish';

it('does not overwrite a reconnect that wins during credential refresh', async () => {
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
		const [target] = await db
			.insert(publishTargets)
			.values({
				id: newId(),
				draftId,
				connectionId,
				status: 'pending',
				approvalRevision: snapshot!.hash,
				createdAt: now,
				updatedAt: now
			})
			.returning();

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
			persistCredentialsIfCurrent(db, TEST_ENV, target, staleConnection, oldCiphertext, {
				xUserId: 'account-a',
				accessToken: 'refreshed-token'
			})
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
