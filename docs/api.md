# API

The browser UI uses the `cog_session` cookie after TOTP. Scripts, Shortcuts and
cron use a personal API key instead — no login, no cookies. Manage it in
**Settings → API access** (generate, rotate, revoke); the raw key is shown once
and only its hash is stored. Worked examples for the common calls live in-app at
`/api`.

## Authentication

Export your instance URL and a key from **Settings → API access**:

```sh
export APP_URL=https://cogsend.<account>.workers.dev
export COGSEND_API_KEY=cog_...

curl -s "$APP_URL/api/connections" -H "Authorization: Bearer $COGSEND_API_KEY"
```

`X-API-Key` works as an alternative header; never put the key in the URL. The key
acts as you on drafts, variants, media, publish, schedule, queue, settings, and
reads — but it can never connect, re-verify or disconnect accounts, or create,
rotate, or revoke keys (those stay in the browser session). The global
`API_TOKEN` Worker secret still works as a bearer for backwards compatibility, on
exactly the same routes as a personal key — it cannot reach the session-only ones
either — but prefer the personal key for scripts: it is revocable without
touching the scheduler.

## Examples

Create a draft, then publish it to one account:

```sh
curl -s -X POST "$APP_URL/api/drafts" \
  -H "Authorization: Bearer $COGSEND_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title":"Hello","baseBody":"from a script"}'

curl -s -X POST "$APP_URL/api/drafts/DRAFT_ID/publish" \
  -H "Authorization: Bearer $COGSEND_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"connectionIds":["CONN_ID"]}'
```

## Limits

- A body is capped at 100,000 characters, and a variant may carry at most 100 explicit `threadSegments`.
- Each platform's own text and media limits are checked again at publish, so what the API accepts is not necessarily what a platform will take.

## Publishing behaviour

- Publishing the same draft and account twice reuses the row. Already-published accounts come back `skipped: true`.
- A publish that is still running on that account answers **409** with `inFlight` (the connection ids) — wait, then try again.
- A retried segment carries the same platform-side id as its first attempt, so a thread that failed half-way does not double-post what already went out (Mastodon remembers the id for an hour, Bluesky refuses to overwrite the record).
- Sending several connection ids in one request publishes them in order. The first always runs; each further one runs only if it fits in what is left of the request's Cloudflare call budget (50 on Workers Free, see `SUBREQUEST_LIMIT` in [Configuration](configuration.md#secrets)). The ones that don't fit come back with `status: "pending"` and `deferred: true`. They are already due and go out on the next scheduler tick, so don't send them again. For the fastest results, send one connection id per request. If a request still runs out, it answers `200` with `stopped: true`, `stoppedError`, and the results it did get — the accounts after the last entry were not completed and are still due (a target the failure interrupted is left retryable, never `publishing`), so send those ids again. A `500` means nothing was recorded; check the draft before retrying.
- Do not call `/api/targets/:id/retry` unless the row is `failed` (or a stuck `publishing` older than 15 minutes).
- Schedule returns **409** if that account is already published or still publishing. Check `error`, `alreadyPublished`, and `inFlight` instead of treating HTTP 200 as "it was scheduled".

## Read an approval revision

GET /api/drafts/:id?view=approval returns an approval record for a reader of the owned draft. The response contains the current approved revision hash, approval time and exact destination IDs while the draft still matches its approval and all selected connections are active. Otherwise the revision and approval time are null and the destination list is empty. An intake-only key cannot read it. Use this separate view when an agent needs to check approval before proposing a delivery.

# Fleet Social draft intake

Fleet product feeds should use a key with only the `intake` scope, generated in Settings. It can call `POST /api/drafts` and cannot approve, schedule, publish, or reconcile outcomes. The instance has one active API key, so generating an intake key replaces any existing API key; browser sessions remain separate.

Send a canonical active `projectId` and a stable `sourceRef` for idempotency:

```json
{
	"projectId": "codevetter",
	"sourceRef": "release:1.14.3",
	"baseBody": "Draft announcement for owner review"
}
```

The first request creates a draft; a repeated `(projectId, sourceRef)` returns the existing draft without changing its content. The owner selects connected destinations and approves the saved revision in Compose. Any copy, media, platform variant, or destination change requires renewed approval. If a provider response is uncertain, Posts asks the owner to inspect that account and record the live post URL or confirm no post exists before a manual retry.

## Submit draft copy with a local MCP client

Provide the instance origin and a personal key with the **Fleet draft intake** scope through `FLEET_SOCIAL_MCP_INTAKE_KEY` to enable `create_fleet_social_draft`. Supply an active project ID, source reference, and draft copy. The reply gives the draft ID and whether it already existed. The owner opens the draft in Fleet Social, selects destinations, and approves the saved revision. Keep the same source reference when retrying a draft submission.

The instance uses one active personal API key. To configure both workspace reads and draft intake in one client, the same key must be authorized for both scopes and supplied explicitly in both settings. The separate approved-scheduling token can be used alongside it.

## Schedule with a local MCP client

In Fleet Social Settings, generate the separate **MCP approved scheduling** token. It does not replace your personal API key, and you can revoke it independently. The token is shown once. Configure your client to run `node /absolute/path/to/fleet-social/scripts/fleet-social-mcp.mjs` after installing the repository's development dependencies. Set `FLEET_SOCIAL_BASE_URL` to the instance's HTTPS origin and provide the token through your client's environment as `FLEET_SOCIAL_MCP_SCHEDULE_KEY`. Existing schedule-scoped API keys continue to work. If Cloudflare Access also protects that origin, configure both `FLEET_SOCIAL_ACCESS_CLIENT_ID` and `FLEET_SOCIAL_ACCESS_CLIENT_SECRET`; the MCP client sends them only to the configured HTTPS origin.

The token can read only approved-draft metadata, the receipt for its exact current approval revision, and schedule that revision. Read approval and destination IDs with `get_draft_approval`, then call `schedule_approved_draft` with its revision, the intended delivery time, and the complete approved destination set (`connectionIds`). Read per-destination status and scheduled time with `get_approved_schedule_receipt`, passing the same revision. A superseded revision is rejected; the receipt does not include draft content or provider errors. The token cannot edit drafts, publish immediately, or access other API routes. One schedule supports up to 10 destinations. Approve any edits in Fleet Social before scheduling again. If a queued revision no longer matches the current approval at delivery time, Fleet Social marks that delivery failed.

Approved scheduling requires a verified canonical provider account ID for every destination. Reconnect legacy accounts from the **Accounts** page before scheduling them through MCP.

## Read the workspace with the same MCP client

Provide a personal API key with the **Read** scope through `FLEET_SOCIAL_MCP_READ_KEY` to enable draft summaries, the delivery queue, delivery insights and connected accounts. The personal key slot holds one active key, so generating a replacement revokes the previous personal key. The separate approved-scheduling token works alongside the read key. You can configure only the read key for a read-only client.

The tools return draft titles and IDs, project and delivery status, dates, account handles, and delivery aggregates. They exclude post copy, attached media, account credentials and raw provider errors.

## Generated media

Any generator hands its finished video or image to Fleet Social the same way: a local clipping agent such as Mashup, a cloud render job, or a generation API called on a schedule. Create or find the draft as above, then attach the file to it with `POST /api/drafts/:id/media` as multipart form data with a `file` field and a `receipt` field holding this JSON:

```json
{
	"schema": "fleet.media-receipt.v1",
	"generator": { "kind": "cloud", "name": "clip-agent", "version": "2.1.0", "runId": "run-8812" },
	"output": { "sha256": "<hex digest of the file>", "bytes": 4819230, "mime": "video/mp4" },
	"sources": [
		{
			"title": "Founder interview",
			"creator": "Example Show",
			"sourceUrl": "https://example.com/episode-4",
			"license": "CC BY 4.0",
			"licenseUrl": "https://creativecommons.org/licenses/by/4.0/"
		}
	]
}
```

- `generator.kind` is `local`, `cloud` or `api`. Mashup's own `fleet.mashup-media-receipt.v1` export is also accepted as it is.
- The server hashes the upload and refuses it with **400** unless the size, type and SHA-256 match the receipt. Posting the same file to the same draft again returns **200** with `existing: true` and stores nothing new, so a generator can retry after a dropped connection.
- An intake key needs a receipt, and it can only add media to a draft that intake created and that the owner has not yet approved or scheduled. After that it gets **409**, and changes are made by the owner.
- Review shows the generator, the matched digest and the credited sources. Approval still belongs to the owner's session.
- Uploads are limited to 95 MB per file.

The `media:push` script does both calls for a file on disk. It sends the instance's own `Origin`, which SvelteKit requires on every multipart POST. Any other client must send it too. Set `FLEET_SOCIAL_URL` and `FLEET_SOCIAL_API_KEY`, plus `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` when the instance is behind [Cloudflare Access](access.md):

```sh
npm run media:push -- --project codevetter --source-ref mashup:edit-42 --file out/video.mp4 --receipt out/media-receipt.json
npm run media:push -- --project codevetter --source-ref clip-agent:run-8812 --file clip.mp4 --generator clip-agent --kind local --caption "Draft caption"
```

Without `--receipt`, the script writes a receipt for the named generator from the file itself.

## Scheduled generation

**Planned** (`/generate`) lets you plan a release before its media exists. Choose a project, a generator, a brief and a release time. The generator is asked for media a lead time ahead of the release, which defaults to six hours and is set per generator.

- A **cloud** or **API** generator is registered with a webhook URL and gets a signing secret, which is shown once. When a slot is due, the scheduler tick POSTs a `fleet.generation-request.v1` JSON body to the webhook. The body carries `slotId`, `projectId`, `title`, `brief`, `plannedFor` and an `intake` block with the `sourceRef` and URLs to push to. The request is signed: `X-Fleet-Signature` is `sha256=` plus the hex HMAC-SHA256 of `<X-Fleet-Timestamp>.<raw body>` under that secret. Any 2xx counts as accepted. Other responses and timeouts are retried after 2, 4, 8 and 16 minutes, and the slot is marked failed after five attempts.
- A **local** generator cannot be reached by the Worker, so it collects its work instead. `POST /api/generation/claim` with `{ "generator": "<name>" }` and an intake key returns the due requests in the same format. Requests that are still unfinished are returned again, so a generator that crashed picks its work back up.
- Either way, the generator answers through draft intake with the request's `projectId` and `intake.sourceRef` (`slot:<id>`), then attaches media with a receipt as above. A draft for an unknown slot, or with a different project, is refused. The slot becomes ready when the media arrives, and the review page then suggests the planned release time.
- The calendar shows each slot as awaiting generation, generating, ready for review, failed or late. A slot is late when its release time has passed with no media. Once the delivery is scheduled, the slot no longer appears on the calendar and the delivery shows in its place. Failed or late slots can be retried, and any slot without media can be cancelled.

A local generator's loop, with the same environment as `media:push`:

```sh
npm run generation:claim -- --generator mashup --json
npm run media:push -- --project codevetter --source-ref slot:<id> --file out/video.mp4 --receipt out/media-receipt.json
```

Registering or removing a generator needs a browser session. Planning, cancelling and retrying slots work from a session or a `write` key.

## Upstream API reference
