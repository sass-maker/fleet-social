import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import type { SQL } from 'drizzle-orm';
import * as schema from './schema';

export function createD1Db(d1: D1Database) {
	return drizzleD1(d1, { schema });
}

/**
 * Run independent statements in one database round trip (one D1 batch call in
 * prod, one libsql batch call in tests). D1 applies the batch transactionally;
 * callers can use conditional writes to report per-row conflicts. Drizzle
 * types batch results as unknown[], so callers cast the positional results.
 */
export async function batchQueries(db: AppDb, queries: unknown[]): Promise<unknown[]> {
	const capable = db as unknown as { batch: (q: unknown[]) => Promise<unknown[]> };
	// async so a driver that throws before returning a promise still rejects:
	// callers attach .catch() and must not have the throw escape past it.
	return capable.batch(queries);
}

/** Execute raw SQL with D1/libsql's transactional batch, preserving RETURNING rows. */
export async function batchSql(db: AppDb, statements: SQL[]): Promise<unknown[]> {
	const internal = db as unknown as {
		dialect: { sqlToQuery: (statement: SQL) => { sql: string; params: unknown[] } };
		$client: {
			prepare?: (query: string) => { bind: (...values: unknown[]) => unknown };
			batch: (statements: unknown[]) => Promise<unknown[]>;
		};
	};
	const queries = statements.map((statement) => internal.dialect.sqlToQuery(statement));
	const prepared = internal.$client.prepare
		? queries.map((query) => internal.$client.prepare!(query.sql).bind(...query.params))
		: queries.map((query) => [query.sql, query.params]);
	return internal.$client.batch(prepared);
}

/** Async SQLite surface shared by D1 (prod) and libsql (tests). */
export type AppDb = BaseSQLiteDatabase<'async', unknown, typeof schema>;

export function newId(): string {
	return crypto.randomUUID();
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

/**
 * Split an id list into D1-safe IN() chunks (bound-variable limit). Query
 * each chunk and concatenate. Keeps list endpoints flat-capped instead of
 * crashing once a user accumulates hundreds of drafts.
 */
export const IN_CHUNK_SIZE = 100;

export function chunkIds(ids: string[], size: number = IN_CHUNK_SIZE): string[][] {
	const out: string[][] = [];
	for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
	return out;
}

export async function first<T>(rows: Promise<T[]> | T[]): Promise<T | undefined> {
	const list = await rows;
	return list[0];
}
