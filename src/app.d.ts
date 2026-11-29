import type { AppDb } from '$lib/server/db/client';
import type { AppEnv } from '$lib/server/env';
import type { SessionUser } from '$lib/server/auth';
import type { MediaStore } from '$lib/server/media';
import type { QueueLike } from '$lib/server/scheduler';
import type { SubrequestBudget } from '$lib/server/budget';

declare global {
	/** Injected by vite.config.ts from package.json — the running version. */
	const __APP_VERSION__: string;

	namespace App {
		interface Platform {
			env: Env;
			ctx: Pick<ExecutionContext, 'waitUntil'>;
			caches: CacheStorage;
			cf?: IncomingRequestCfProperties;
		}

		interface Locals {
			rehearsal?: boolean;
			db: AppDb;
			env: AppEnv;
			media: MediaStore;
			queue: QueueLike | null;
			user: SessionUser | null;
			// How locals.user was established: interactive cookie session vs
			// a bearer credential (API_TOKEN machine user or API key).
			authMethod: 'session' | 'access' | 'bearer' | null;
			// API-key scopes (null for sessions and the env API_TOKEN operator
			// key, which stay unrestricted). Null = no scope check.
			apiKeyScopes: string[] | null;
			// This request's subrequest count (D1, R2, queue, provider fetches).
			budget: SubrequestBudget;
		}
	}
}

export {};
