import { WorkerEntrypoint as FleetUsageWorkerEntrypoint } from 'cloudflare:workers';

const fleetUsageWindowMs = 30 * 86_400_000;
const fleetUsageTableLimit = 5_000;
const fleetUsageGap =
	'Users means distinct account IDs with retained verified-session, draft-touch or approved-successful-delivery metadata. Machine/API draft updates, QA and passive sessions may be included. Deleted drafts and purged sessions are absent, so this is a lower bound from retained data. Read-only Access visits without stored activity may be missed. Empty retained data remains unknown and cannot establish inactivity or closure. Core use is unqualified because retained metadata cannot distinguish natural use from QA or automation.';

// Bound indexed candidates before applying residual filters. Expired sessions
// cannot have valid activity after expiry; draft writes update updated_at on
// creation and touch. Current windows remain measurable as old history grows.
const fleetUsageSql = `
WITH
	retained_users AS MATERIALIZED (
		SELECT id FROM users LIMIT 101
	),
	retained_sessions AS MATERIALIZED (
		SELECT user_id, mfa_verified, created_at, last_seen_at
		FROM sessions INDEXED BY sessions_expires_idx
		WHERE expires_at >= ?1 LIMIT ${fleetUsageTableLimit + 1}
	),
	recent_drafts AS MATERIALIZED (
		SELECT d.user_id FROM retained_users u
		CROSS JOIN drafts d INDEXED BY drafts_user_updated_idx ON d.user_id = u.id
		WHERE d.updated_at BETWEEN ?1 AND ?2 LIMIT ${fleetUsageTableLimit + 1}
	),
	recent_targets AS MATERIALIZED (
		SELECT draft_id, updated_at,
			(approval_revision IS NOT NULL AND approval_revision <> '') AS has_revision
		FROM publish_targets INDEXED BY publish_targets_status_updated_idx
		WHERE status = 'published' AND updated_at BETWEEN ?1 AND ?2 LIMIT ${fleetUsageTableLimit + 1}
	),
	bounds AS (
		SELECT
			(SELECT count(*) FROM retained_users) > 100
			OR (SELECT count(*) FROM retained_sessions) > ${fleetUsageTableLimit}
			OR (SELECT count(*) FROM recent_drafts) > ${fleetUsageTableLimit}
			OR (SELECT count(*) FROM recent_targets) > ${fleetUsageTableLimit} AS exceeded
	),
	events AS MATERIALIZED (
		SELECT user_id FROM retained_sessions
		WHERE mfa_verified = 1
			AND max(created_at, coalesce(last_seen_at, created_at)) BETWEEN ?1 AND ?2
		UNION ALL
		SELECT user_id FROM recent_drafts
		UNION ALL
		SELECT d.user_id FROM recent_targets t
		CROSS JOIN drafts d INDEXED BY sqlite_autoindex_drafts_1 ON d.id = t.draft_id
		WHERE t.has_revision OR (d.approval_hash IS NOT NULL AND d.approval_hash <> ''
			AND d.approved_at <= t.updated_at)
	)
SELECT exceeded,
	CASE WHEN NOT exceeded THEN (SELECT count(DISTINCT user_id) FROM events) END AS account_count,
	CASE WHEN NOT exceeded THEN (SELECT count(*) FROM events) END AS action_events
FROM bounds
`;

// A provider can return success to a preempted attempt. Only the winning
// attempt for the retained remote post counts. Group before filtering by
// day so a retry cannot move an earlier delivery into yesterday.
const fleetDailySql = `
WITH attempts AS MATERIALIZED (
	SELECT publish_target_id, started_at, finished_at,
		CASE WHEN success = 1 AND json_valid(response_summary)
			THEN CASE WHEN json_type(response_summary, '$.preempted') = 'false'
				THEN json_extract(response_summary, '$.remotePostId') END
		END AS remote_id
	FROM publish_attempts LIMIT ${fleetUsageTableLimit + 1}
), deliveries AS (
	SELECT a.publish_target_id, min(a.finished_at) AS delivered,
		min(typeof(a.started_at) = 'integer' AND typeof(a.finished_at) = 'integer'
			AND a.started_at > 0 AND a.finished_at BETWEEN a.started_at AND ?3) AS valid
	FROM attempts a
	CROSS JOIN publish_targets t ON t.id = a.publish_target_id
	CROSS JOIN drafts d ON d.id = t.draft_id
	WHERE t.status = 'published' AND t.remote_post_id = a.remote_id AND a.remote_id <> ''
		AND (length(trim(t.approval_revision)) > 0
			OR (length(trim(d.approval_hash)) > 0 AND d.approved_at <= a.started_at))
	GROUP BY a.publish_target_id
)
SELECT CASE WHEN (SELECT count(*) FROM attempts) <= ${fleetUsageTableLimit}
	AND count(*) = count(CASE WHEN valid THEN 1 END)
	THEN count(CASE WHEN delivered >= ?1 AND delivered < ?2 THEN 1 END)
	END AS total
FROM deliveries
`;

export class FleetSocialUsageAggregate extends FleetUsageWorkerEntrypoint {
	async daily(...args) {
		if (args.length || this.env.FLEET_USAGE_AGGREGATE_ENABLED !== '1' || !this.env.DB) return null;
		const now = Date.now();
		const offset = 19_800_000;
		const day = 86_400_000;
		const end = Math.floor((now + offset) / day) * day - offset;
		try {
			const date = new Date(end - day + offset).toISOString().slice(0, 10);
			const row = await this.env.DB.prepare(fleetDailySql)
				.bind(end - day, end, now)
				.first();
			const count = row?.total;
			return Number.isSafeInteger(count) && count >= 0 && count <= fleetUsageTableLimit
				? { date, count }
				: null;
		} catch {
			return null;
		}
	}

	async read(...args) {
		const end = Date.now();
		const start = end - fleetUsageWindowMs;
		const windowStart = new Date(start).toISOString();
		const windowEnd = new Date(end).toISOString();
		const base = {
			format: 'app-health.fleet-social.aggregate.v1',
			source: 'fleet-social.aggregate-ledger',
			unit: 'users',
			observedAt: windowEnd,
			windowStart,
			windowEnd,
			window: `${windowStart} to ${windowEnd}`,
			sampled: false,
			gap: fleetUsageGap
		};
		const unavailable = (reason, actionEvents = null) => ({
			...base,
			status: 'unavailable',
			reason,
			count: null,
			actionEvents
		});
		if (this.env.FLEET_USAGE_AGGREGATE_ENABLED !== '1') return unavailable('disabled');
		if (args.length || !this.env.DB) return unavailable('source-unavailable');
		try {
			const row = await this.env.DB.prepare(fleetUsageSql).bind(start, end).first();
			if (row?.exceeded === 1) return unavailable('scan-limit-exceeded');
			if (
				row?.exceeded !== 0 ||
				!Number.isSafeInteger(row.account_count) ||
				!Number.isSafeInteger(row.action_events) ||
				row.account_count < 0 ||
				row.action_events < row.account_count ||
				row.action_events > 3 * fleetUsageTableLimit
			) {
				return unavailable('source-unavailable');
			}
			if (row.action_events === 0) return unavailable('no-retained-evidence', 0);
			if (row.account_count === 0) return unavailable('source-unavailable');
			return {
				...base,
				status: 'available',
				reason: 'measured',
				count: row.account_count,
				actionEvents: row.action_events
			};
		} catch {
			return unavailable('source-unavailable');
		}
	}
}
