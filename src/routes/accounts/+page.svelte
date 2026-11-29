<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { ChevronDown, Plus, X } from '@lucide/svelte';
	import { fade, fly } from 'svelte/transition';
	import ConfirmDialog from '$lib/components/ConfirmDialog.svelte';
	import CopyButton from '$lib/components/CopyButton.svelte';
	import AccountAvatar from '$lib/components/AccountAvatar.svelte';
	import SocialIcon from '$lib/components/SocialIcon.svelte';
	import { accountLabel, displayHost, platformName, platformRank } from '$lib/domain/platforms';
	import { humanizeError } from '$lib/domain/human-error';
	import {
		PLATFORM_SETUP,
		callbackUri,
		emptyStateSentence,
		isOAuthPlatform,
		missingSecrets,
		needsSetup,
		platformSecretNames,
		secretsPutCommandFor,
		setupGuideUrl,
		type OAuthPlatformId
	} from '$lib/domain/platform-setup';
	import { sessionExpiredIfUnauthorized } from '$lib/components/session-expired';
	import { dialogFocus } from '$lib/components/dialog-focus';

	let { data } = $props();

	type Connection = {
		id: string;
		platform: string;
		handle: string | null;
		displayName: string | null;
		avatarUrl?: string | null;
		instanceUrl: string | null;
		status: string;
	};

	// Same order load() applies after a refresh, so the first paint matches it.
	// svelte-ignore state_referenced_locally
	let connections = $state<Connection[]>(
		[...(data.connections ?? [])].sort(
			(a: Connection, b: Connection) => platformRank(a.platform) - platformRank(b.platform)
		)
	);
	// svelte-ignore state_referenced_locally
	let configured = $state<{
		linkedin: boolean;
		threads: boolean;
		x: boolean;
		youtube: boolean;
		instagram: boolean;
	}>(
		data.configured ?? {
			linkedin: true,
			threads: true,
			x: true,
			youtube: true,
			instagram: true
		}
	);
	// Per-secret presence from the API. The panel names the missing half of a
	// half-configured platform instead of repeating "no credentials yet" for a
	// client id that is already uploaded.
	// svelte-ignore state_referenced_locally
	let secretPresence = $state<Record<string, boolean>>(data.secrets ?? {});
	let handle = $state('');
	let appPassword = $state('');
	let instanceUrl = $state('');
	let msg = $state<string | null>(null);
	// svelte-ignore state_referenced_locally
	let err = $state<string | null>(data.loadFailed ? 'Could not load accounts' : null);
	let loading = $state(false);
	// First-load flag: while true show skeleton rows instead of the
	// "No accounts yet" empty state (avoids flash on every visit).
	let initialLoading = $state(false);
	// Distinguishes "the list is empty" from "the list never arrived": the
	// former gets the connect prompt, the latter must not.
	// svelte-ignore state_referenced_locally
	let loadFailed = $state(Boolean(data.loadFailed));
	let verifying = $state<string | null>(null);
	let pendingDisconnect = $state<{ id: string; label: string } | null>(null);
	let disconnectBusy = $state(false);
	let showConnectDialog = $state(false);
	let modalForm = $state<'none' | 'bluesky' | 'mastodon' | 'youtube-consent'>('none');
	// svelte-ignore state_referenced_locally
	let consentAccepted = $state(Boolean(data.youtubeConsent));
	let consentChecked = $state(false);
	let connectAfterConsent = $state(true);
	// Set when the picked platform has no credentials on this deployment: the
	// dialog shows its setup steps instead of a request that can only fail.
	let setupPanel = $state<OAuthPlatformId | null>(null);
	// The deployment's own APP_URL, for the redirect URI the provider needs.
	// svelte-ignore state_referenced_locally
	let appUrl = $state(data.appUrl ?? '');
	let connectCloseBtn: HTMLButtonElement | null = $state(null);

	const availablePlatforms = [
		{
			id: 'instagram',
			name: 'Instagram',
			description: 'Connect your Creator or Business account for Reels',
			form: null
		},
		{
			id: 'youtube',
			name: 'YouTube',
			description: 'Connect your channel for private Shorts and videos',
			form: null
		},
		{
			id: 'x',
			name: 'X',
			description: 'Post with the X API (uses pay-per-use credits)',
			form: null
		},
		{
			id: 'threads',
			name: 'Threads',
			description: 'Connect your Threads account',
			form: null
		},
		{
			id: 'linkedin',
			name: 'LinkedIn',
			description: 'Connect your personal or company page',
			form: null
		},
		{
			id: 'mastodon',
			name: 'Mastodon',
			description: 'Connect via your instance',
			form: 'mastodon' as const
		},
		{
			id: 'bluesky',
			name: 'Bluesky',
			description: 'Connect with handle + app password',
			form: 'bluesky' as const
		}
	];

	async function load() {
		if (connections.length === 0) initialLoading = true;
		loadFailed = false;
		err = null;
		try {
			const res = await fetch('/api/connections');
			if (sessionExpiredIfUnauthorized(res)) {
				loadFailed = true;
				return;
			}
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				loadFailed = true;
				err = humanizeError(payload.error || 'Could not load accounts');
				return;
			}
			connections = [...(payload.connections || [])].sort(
				(a: Connection, b: Connection) => platformRank(a.platform) - platformRank(b.platform)
			);
			if (typeof payload.appUrl === 'string') appUrl = payload.appUrl;
			if (payload.configured && typeof payload.configured === 'object') {
				configured = {
					linkedin: payload.configured.linkedin !== false,
					threads: payload.configured.threads !== false,
					x: payload.configured.x !== false,
					youtube: payload.configured.youtube !== false,
					instagram: payload.configured.instagram !== false
				};
			}
			if (payload.secrets && typeof payload.secrets === 'object') {
				secretPresence = payload.secrets as Record<string, boolean>;
			}
		} catch (e) {
			loadFailed = true;
			err = humanizeError(e instanceof Error ? e.message : 'Could not load accounts');
		} finally {
			initialLoading = false;
		}
	}

	async function connectBluesky(e: Event) {
		e.preventDefault();
		loading = true;
		err = null;
		msg = null;
		try {
			const res = await fetch('/api/connections/bluesky', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ handle, appPassword })
			});
			const payload = await res.json();
			if (!res.ok) throw new Error(payload.error || 'Failed');
			msg = `Connected Bluesky as ${payload.connection.handle}`;
			appPassword = '';
			closeConnectDialog();
			await load();
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : 'Failed');
		} finally {
			loading = false;
		}
	}

	async function connectOAuth(
		platform: 'mastodon' | 'linkedin' | 'threads' | 'x' | 'youtube' | 'instagram',
		body: Record<string, string>
	) {
		loading = true;
		err = null;
		try {
			const res = await fetch(`/api/connections/${platform}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				// The secrets can be missing even when `configured` said otherwise
				// (a deployment that lost them, or this page still loading). The
				// route answers with a code, so this opens the setup steps instead
				// of a red banner naming environment variables.
				if (payload.code === 'platform_not_configured' && isOAuthPlatform(platform)) {
					showSetupPanel(platform);
					loading = false;
					return;
				}
				throw new Error(payload.error || 'Failed');
			}
			window.location.href = payload.authorizeUrl;
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : 'Failed');
			loading = false;
		}
	}

	async function connectMastodon(e: Event) {
		e.preventDefault();
		loading = true;
		err = null;
		await connectOAuth('mastodon', { instanceUrl });
	}

	async function acceptYoutubeConsent(e: Event) {
		e.preventDefault();
		if (!consentChecked) return;
		loading = true;
		err = null;
		try {
			const res = await fetch('/api/connections/youtube/consent', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ accepted: true })
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || 'Could not save privacy agreement');
			consentAccepted = true;
			if (connectAfterConsent) {
				await connectOAuth('youtube', {});
			} else {
				closeConnectDialog();
				msg = 'YouTube privacy agreement saved';
			}
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : 'Could not save privacy agreement');
		} finally {
			loading = false;
		}
	}

	function showYoutubeConsent(connectAfter: boolean) {
		err = null;
		consentChecked = false;
		connectAfterConsent = connectAfter;
		modalForm = 'youtube-consent';
		showConnectDialog = true;
	}

	function pickPlatform(id: string) {
		const found = availablePlatforms.find((p) => p.id === id);
		if (!found) return;
		if (found.form) {
			modalForm = found.form;
			return;
		}
		// A platform this deployment has no credentials for cannot be connected,
		// so say what it needs instead of requesting an authorize URL.
		if (needsSetup(id, configured)) {
			showSetupPanel(id as OAuthPlatformId);
			return;
		}
		if (id === 'youtube' && !consentAccepted) {
			showYoutubeConsent(true);
			return;
		}
		if (isOAuthPlatform(id)) void connectOAuth(id, {});
	}

	function openConnectDialog() {
		// A new attempt supersedes whatever the last one reported.
		err = null;
		modalForm = 'none';
		setupPanel = null;
		showConnectDialog = true;
	}

	function showSetupPanel(platform: OAuthPlatformId) {
		err = null;
		modalForm = 'none';
		setupPanel = platform;
		showConnectDialog = true;
	}

	function closeConnectDialog() {
		showConnectDialog = false;
		modalForm = 'none';
		setupPanel = null;
	}

	function backToPlatforms() {
		modalForm = 'none';
		setupPanel = null;
	}

	async function confirmDisconnect() {
		if (!pendingDisconnect) return;
		disconnectBusy = true;
		err = null;
		try {
			const res = await fetch(`/api/connections/${pendingDisconnect.id}`, {
				method: 'DELETE'
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				throw new Error(payload.error || 'Could not disconnect');
			}
			const removed = Number(payload.removed ?? 0);
			const archived = Number(payload.archived ?? 0);
			const details = [
				removed ? `${removed} scheduled post${removed === 1 ? '' : 's'} removed` : '',
				archived ? `${archived} published post${archived === 1 ? '' : 's'} kept` : ''
			].filter(Boolean);
			msg = `Disconnected ${pendingDisconnect.label}${details.length ? ` — ${details.join(' · ')}` : ''}`;
			await load();
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : 'Could not disconnect');
		} finally {
			disconnectBusy = false;
			pendingDisconnect = null;
		}
	}

	// Re-enter the OAuth flow for a dead connection. Server callbacks upsert
	// by (user, platform, handle) and flip status back to active, so targets
	// stay attached to the same connection row. Bluesky is credential-based:
	// open its dialog prefilled instead.
	function reconnectAccount(account: Connection) {
		err = null;
		if (account.platform === 'bluesky') {
			handle = account.handle ?? '';
			appPassword = '';
			openConnectDialog();
			modalForm = 'bluesky';
			return;
		}
		if (account.platform === 'mastodon') {
			if (!account.instanceUrl) {
				err = 'Missing instance URL — disconnect and connect again';
				return;
			}
			void connectOAuth('mastodon', { instanceUrl: account.instanceUrl });
			return;
		}
		if (
			account.platform === 'linkedin' ||
			account.platform === 'threads' ||
			account.platform === 'x' ||
			account.platform === 'youtube' ||
			account.platform === 'instagram'
		) {
			if (needsSetup(account.platform, configured)) {
				showSetupPanel(account.platform);
				return;
			}
			if (account.platform === 'youtube' && !consentAccepted) {
				showYoutubeConsent(true);
				return;
			}
			void connectOAuth(account.platform, {});
			return;
		}
		void verify(account.id);
	}

	async function verify(id: string) {
		verifying = id;
		err = null;
		try {
			const res = await fetch(`/api/connections/${id}/verify`, { method: 'POST' });
			const payload = await res.json();
			if (!res.ok) throw new Error(payload.error || 'Could not verify');
			msg = 'Account is active again';
			await load();
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : 'Could not verify');
		} finally {
			verifying = null;
		}
	}

	onMount(() => {
		const params = page.url.searchParams;
		const connected = params.get('connected');
		const failure = params.get('error');
		if (connected) msg = `Connected ${connected}`;
		if (failure) err = humanizeError(failure);
		// Read once, then drop them from the address bar. The callback redirect
		// is a full page load, so a stale `?error=` used to be replayed on every
		// reload — an old failure sitting above a connection that has since
		// succeeded, which reads as "still broken" and cannot be dismissed.
		if (connected || failure) {
			const url = new URL(page.url.href);
			url.search = '';
			history.replaceState(history.state, '', url);
		}
	});
</script>

<div class="mx-auto flex w-full max-w-2xl flex-1 flex-col">
	<div class="mb-8 flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
		<div>
			<p class="text-[11px] font-bold tracking-widest text-stone-500 uppercase">Integrations</p>
			<h1 class="mt-2 text-3xl font-extrabold tracking-tight text-foreground">
				Connected Accounts
			</h1>
		</div>
		<button
			type="button"
			onclick={openConnectDialog}
			class="inline-flex items-center gap-2 rounded-full bg-stone-900 px-5 py-2.5 text-[13px] font-bold text-white shadow-md transition-all hover:bg-stone-800"
		>
			<Plus class="h-4 w-4" />
			<span>Connect new</span>
		</button>
	</div>

	{#if msg || err}
		<div
			class="mb-4 rounded-xl px-3 py-2 text-sm {err
				? 'bg-red-50 text-red-700'
				: 'bg-emerald-50 text-emerald-800'}"
			role="alert"
		>
			{err || msg}
		</div>
	{/if}

	{#if !consentAccepted && connections.some((account) => account.platform === 'youtube')}
		<div
			class="mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
		>
			<p class="min-w-0 flex-1">
				Review the current privacy policy before Fleet Social uses this YouTube connection again.
			</p>
			<button type="button" class="font-bold underline" onclick={() => showYoutubeConsent(false)}
				>Review and agree</button
			>
		</div>
	{/if}

	<div
		class="overflow-hidden rounded-[2rem] border border-stone-200/80 bg-card shadow-[0_8px_30px_-12px_rgb(28_25_23/0.06)]"
	>
		{#if initialLoading && connections.length === 0}
			<div class="animate-pulse" aria-hidden="true">
				{#each [0, 1, 2] as i (i)}
					<div class="flex items-center gap-4 p-4 sm:px-6 sm:py-4">
						<div class="h-11 w-11 shrink-0 rounded-full bg-stone-100"></div>
						<div class="flex-1">
							<div class="h-4 w-32 rounded bg-stone-100"></div>
							<div class="mt-2 h-3 w-48 rounded bg-stone-100"></div>
						</div>
						<div class="h-5 w-16 rounded bg-stone-100"></div>
					</div>
				{/each}
			</div>
		{:else if loadFailed && connections.length === 0}
			<div class="flex flex-wrap items-center gap-3 p-6">
				<p class="min-w-0 flex-1 text-sm font-medium text-stone-500">
					Accounts could not be loaded. The message above says why — retry in a moment.
				</p>
				<button
					type="button"
					onclick={() => void load()}
					class="rounded-full border border-stone-300 bg-card px-4 py-1.5 text-[12px] font-bold text-foreground transition-colors hover:bg-stone-100"
				>
					Retry
				</button>
			</div>
		{:else if connections.length === 0}
			<p class="p-6 text-sm font-medium text-stone-500">{emptyStateSentence(configured)}</p>
		{:else}
			{#each connections as account, index (account.id)}
				{@const needsReconnect = account.status !== 'active'}
				<div
					class="group flex flex-col justify-between gap-4 p-4 transition-colors hover:bg-stone-50/50 sm:flex-row sm:items-center sm:px-6 sm:py-4 {index !==
					connections.length - 1
						? 'border-b border-stone-100'
						: ''}"
				>
					<div class="flex items-center gap-4">
						<AccountAvatar
							platform={account.platform}
							handle={account.handle}
							displayName={account.displayName}
							avatarUrl={account.avatarUrl}
							size={44}
							title={accountLabel(account.displayName, account.handle, account.instanceUrl) ||
								undefined}
						/>
						<div>
							<h3 class="text-[15px] leading-tight font-extrabold tracking-tight text-foreground">
								{platformName(account.platform)}
							</h3>
							<p
								class="mt-0.5 text-[13px] font-medium text-stone-500"
								title={accountLabel(account.displayName, account.handle, account.instanceUrl) ||
									undefined}
							>
								{#if account.platform === 'linkedin' && account.displayName}
									{account.displayName}
								{:else}
									{accountLabel(account.displayName, account.handle)}
								{/if}
								{account.instanceUrl ? ` · ${displayHost(account.instanceUrl)}` : ''}
							</p>
						</div>
					</div>
					<div class="mt-2 flex items-center justify-between gap-3 sm:mt-0 sm:justify-end">
						{#if needsReconnect}
							<span
								class="rounded bg-amber-50 px-2 py-0.5 text-[10px] font-bold tracking-widest text-amber-700 uppercase"
							>
								{account.status}
							</span>
							<button
								type="button"
								onclick={() => reconnectAccount(account)}
								disabled={verifying === account.id || loading}
								class="text-xs font-bold text-foreground underline">Reconnect</button
							>
							<button
								type="button"
								onclick={() => verify(account.id)}
								disabled={verifying === account.id}
								class="text-xs font-bold text-stone-500 underline"
								>{verifying === account.id ? 'Checking…' : 'Check'}</button
							>
						{:else}
							<span
								class="rounded bg-emerald-50 px-2 py-0.5 text-[10px] font-bold tracking-widest text-emerald-700 uppercase shadow-sm"
							>
								Connected
							</span>
						{/if}
						<button
							type="button"
							onclick={() =>
								(pendingDisconnect = {
									id: account.id,
									label:
										accountLabel(account.displayName, account.handle, account.instanceUrl) ||
										account.platform
								})}
							class="flex h-8 w-8 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-red-50 hover:text-red-700"
							aria-label={`Disconnect ${accountLabel(account.displayName, account.handle, account.instanceUrl) || platformName(account.platform)}`}
							title={`Disconnect ${accountLabel(account.displayName, account.handle, account.instanceUrl) || platformName(account.platform)}`}
						>
							<X class="h-4 w-4" />
						</button>
					</div>
				</div>
			{/each}
		{/if}
	</div>
</div>

{#if showConnectDialog}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
		transition:fade={{ duration: 150 }}
		role="presentation"
	>
		<div
			class="absolute inset-0 bg-stone-900/20 backdrop-blur-sm"
			onclick={closeConnectDialog}
			aria-hidden="true"
		></div>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="connect-dialog-title"
			class="relative max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[2rem] border border-stone-200/80 bg-card p-6 shadow-[0_16px_40px_-12px_rgb(28_25_23/0.15)] sm:p-8"
			transition:fly={{ y: 20, duration: 250, opacity: 0 }}
			use:dialogFocus={{
				onEscape: () => {
					if (!loading) closeConnectDialog();
				}
			}}
		>
			<div class="mb-8 flex items-start justify-between">
				<div>
					<h2
						id="connect-dialog-title"
						class="text-2xl font-extrabold tracking-tight text-foreground"
					>
						Add Integration
					</h2>
					<p class="mt-1.5 text-[13px] font-medium text-stone-500">
						Select a platform to connect to your workspace.
					</p>
				</div>
				<button
					type="button"
					bind:this={connectCloseBtn}
					onclick={closeConnectDialog}
					class="ml-4 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-stone-50 text-stone-500 transition-colors hover:bg-stone-100 hover:text-foreground"
					aria-label="Close add integration dialog"
				>
					<X class="h-5 w-5" />
				</button>
			</div>

			{#if setupPanel}
				{#key setupPanel}
					{@const setup = PLATFORM_SETUP[setupPanel]}
					{@const secretNames = platformSecretNames(setupPanel)}
					{@const missing = missingSecrets(setupPanel, secretPresence)}
					{@const alreadySet = secretNames.filter((name) => secretPresence[name])}
					{@const redirectUri = callbackUri(setupPanel, appUrl || page.url.origin)}
					{@const command = secretsPutCommandFor(missing)}
					<div class="space-y-4" data-testid="platform-setup-panel">
						<button
							type="button"
							onclick={backToPlatforms}
							class="text-[13px] font-bold text-stone-500 hover:text-foreground"
							>← All platforms</button
						>
						<h3 class="text-[17px] font-extrabold tracking-tight text-foreground">
							{platformName(setupPanel)} isn't enabled yet
						</h3>
						<p class="text-xs font-medium text-stone-500">
							This deployment has no {platformName(setupPanel)} app credentials yet. They are Worker secrets,
							so whoever deployed it adds them once.
						</p>
						<div
							class="divide-y divide-stone-200/80 overflow-hidden rounded-xl border border-stone-200/80"
						>
							<details class="group">
								<summary
									data-testid="setup-step-1"
									class="flex cursor-pointer list-none items-center gap-2.5 p-3 text-xs font-bold text-foreground hover:bg-stone-50 [&::-webkit-details-marker]:hidden"
								>
									<span
										class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-900 text-[10px] text-white"
										>1</span
									>
									Create the app
									<ChevronDown
										class="ml-auto h-4 w-4 shrink-0 text-stone-400 transition-transform group-open:rotate-180"
									/>
								</summary>
								<div class="space-y-2 px-3 pb-3 text-xs font-medium text-stone-600">
									<p>
										In the <a
											href={setup.consoleUrl}
											target="_blank"
											rel="noreferrer"
											class="font-bold text-foreground underline">{setup.consoleName}</a
										>. {setup.consoleRequirement}
									</p>
									<p>Register this redirect URI in {setup.redirectField}:</p>
									<div
										class="flex items-center gap-1 rounded-xl border border-stone-200/80 bg-stone-50 py-1 pr-1 pl-3"
									>
										<code
											class="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-foreground select-all"
											data-testid="setup-callback-uri">{redirectUri}</code
										>
										<CopyButton value={redirectUri} ariaLabel="Copy the redirect URI" />
									</div>
								</div>
							</details>
							<details class="group">
								<summary
									data-testid="setup-step-2"
									class="flex cursor-pointer list-none items-center gap-2.5 p-3 text-xs font-bold text-foreground hover:bg-stone-50 [&::-webkit-details-marker]:hidden"
								>
									<span
										class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-900 text-[10px] text-white"
										>2</span
									>
									Add {missing.length === 1 ? 'the missing secret' : 'the secrets'} to .dev.vars
									<ChevronDown
										class="ml-auto h-4 w-4 shrink-0 text-stone-400 transition-transform group-open:rotate-180"
									/>
								</summary>
								<div class="space-y-2 px-3 pb-3 text-xs font-medium text-stone-600">
									<p>
										Put {#each missing as secret, index (secret)}{index > 0 ? ' and ' : ''}<code
												class="font-mono text-[11px] text-foreground">{secret}</code
											>{/each} in
										<code class="font-mono text-[11px] text-foreground">.dev.vars</code> — uncomment the
										line if it is already there, otherwise add it — then run
									</p>
									{#if alreadySet.length}
										<p>
											Already set on the Worker:
											{#each alreadySet as secret, index (secret)}{index > 0 ? ', ' : ''}<code
													class="font-mono text-[11px] text-foreground">{secret}</code
												>{/each}.
										</p>
									{/if}
									<div
										class="flex items-center gap-1 rounded-xl border border-stone-200/80 bg-stone-50 py-1 pr-1 pl-3"
									>
										<code
											class="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-foreground select-all"
											data-testid="setup-command">{command}</code
										>
										<CopyButton value={command} ariaLabel="Copy the secrets command" />
									</div>
									<p class="text-[11px] text-stone-500">
										No checkout on this machine? Add them in the Cloudflare dashboard instead:
										Workers → your Worker → Settings → Variables and Secrets, then press Deploy.
									</p>
								</div>
							</details>
						</div>
						<p class="text-xs font-medium text-stone-500">
							Then reload this page — secrets go live as soon as the command finishes, with no
							redeploy step.
						</p>
						{#if setup.note}
							<p class="text-xs font-medium text-stone-500">{setup.note}</p>
						{/if}
						<a
							href={setupGuideUrl(setupPanel)}
							target="_blank"
							rel="noreferrer"
							class="inline-block text-[13px] font-bold text-foreground underline"
							>Full {platformName(setupPanel)} steps</a
						>
					</div>
				{/key}
			{:else if modalForm === 'none'}
				<div class="grid gap-3">
					{#each availablePlatforms as platform (platform.id)}
						<button
							type="button"
							class="group flex items-center justify-between rounded-[1.5rem] border border-stone-200/80 bg-card p-4 text-left shadow-sm transition-all hover:border-stone-300 hover:shadow-md"
							onclick={() => pickPlatform(platform.id)}
						>
							<div class="flex items-center gap-4">
								<span
									class="flex h-12 w-12 items-center justify-center rounded-[1rem] bg-stone-100 font-bold text-stone-600 shadow-sm transition-colors group-hover:bg-stone-200/50 group-hover:text-foreground"
								>
									<SocialIcon platform={platform.id} className="h-5 w-5" />
								</span>
								<div>
									<h3 class="text-[15px] font-extrabold tracking-tight text-foreground">
										{platform.name}
									</h3>
									<p class="mt-0.5 text-[13px] font-medium text-stone-500">
										{platform.description}
									</p>
								</div>
							</div>
							{#if needsSetup(platform.id, configured)}
								<span
									class="shrink-0 rounded-full border border-stone-200 bg-stone-50 px-3 py-1 text-[11px] font-bold tracking-tight text-stone-500"
									data-testid="needs-setup-{platform.id}">Needs setup</span
								>
							{:else}
								<div
									class="flex h-8 w-8 items-center justify-center rounded-full border border-stone-200 bg-stone-50 text-stone-500 transition-all group-hover:border-stone-900 group-hover:bg-stone-900 group-hover:text-white"
								>
									<Plus class="h-4 w-4" />
								</div>
							{/if}
						</button>
					{/each}
				</div>
			{:else if modalForm === 'youtube-consent'}
				<form onsubmit={acceptYoutubeConsent} class="space-y-4">
					<button
						type="button"
						onclick={backToPlatforms}
						class="text-[13px] font-bold text-stone-500 hover:text-foreground"
						>← All platforms</button
					>
					<h3 class="text-[17px] font-extrabold tracking-tight text-foreground">
						YouTube privacy agreement
					</h3>
					<p class="text-sm leading-relaxed text-stone-600">
						Fleet Social uses YouTube API Services to identify your channel and upload only an
						approved video. Read the <a
							href="/privacy"
							target="_blank"
							rel="noreferrer"
							class="font-bold underline">privacy policy</a
						>
						and
						<a href="/terms" target="_blank" rel="noreferrer" class="font-bold underline">terms</a>,
						including the linked YouTube Terms of Service.
					</p>
					<label
						class="flex items-start gap-3 rounded-xl border border-stone-200 bg-stone-50 p-3 text-sm text-stone-700"
					>
						<input
							type="checkbox"
							bind:checked={consentChecked}
							required
							class="mt-1 size-4 accent-stone-900"
						/>
						<span>I agree to the current Fleet Social privacy policy and terms.</span>
					</label>
					{#if err}<p class="text-sm text-red-600">{err}</p>{/if}
					<button
						type="submit"
						disabled={loading || !consentChecked}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white hover:bg-stone-800 disabled:opacity-50"
						>{loading
							? 'Saving…'
							: connectAfterConsent
								? 'Agree and connect YouTube'
								: 'Agree and continue'}</button
					>
				</form>
			{:else if modalForm === 'bluesky'}
				<form onsubmit={connectBluesky} class="space-y-3">
					<button
						type="button"
						onclick={backToPlatforms}
						class="text-[13px] font-bold text-stone-500 hover:text-foreground"
						>← All platforms</button
					>
					<h3 class="text-[17px] font-extrabold tracking-tight text-foreground">Bluesky</h3>
					<ol class="list-decimal space-y-1 pl-4 text-xs font-medium text-stone-500">
						<li>
							Open
							<a
								href="https://bsky.app/settings/app-passwords"
								target="_blank"
								rel="noreferrer"
								class="underline">bsky.app → Settings → App passwords</a
							>
						</li>
						<li>Create an app password. Never use your main password.</li>
						<li>Paste handle + the xxxx-xxxx-xxxx-xxxx code below.</li>
					</ol>
					<input
						type="text"
						placeholder="handle.bsky.social"
						aria-label="Bluesky handle"
						bind:value={handle}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-foreground focus:border-stone-400 focus:bg-card focus:outline-none"
						required
					/>
					<input
						type="password"
						placeholder="App password (xxxx-xxxx-xxxx-xxxx)"
						aria-label="Bluesky app password"
						bind:value={appPassword}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-foreground focus:border-stone-400 focus:bg-card focus:outline-none"
						required
						autocomplete="off"
					/>
					{#if err}
						<p class="text-sm text-red-600">{err}</p>
					{/if}
					<button
						type="submit"
						disabled={loading}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
						>{loading ? 'Connecting…' : 'Connect Bluesky'}</button
					>
				</form>
			{:else}
				<form onsubmit={connectMastodon} class="space-y-3">
					<button
						type="button"
						onclick={backToPlatforms}
						class="text-[13px] font-bold text-stone-500 hover:text-foreground"
						>← All platforms</button
					>
					<h3 class="text-[17px] font-extrabold tracking-tight text-foreground">Mastodon</h3>
					<p class="text-xs font-medium text-stone-500">
						Enter your instance (mastodon.social, hachyderm.io, …). You'll authorize on that site.
					</p>
					<input
						type="text"
						placeholder="https://mastodon.social"
						aria-label="Mastodon instance URL"
						bind:value={instanceUrl}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-foreground focus:border-stone-400 focus:bg-card focus:outline-none"
						required
					/>
					{#if err}
						<p class="text-sm text-red-600">{err}</p>
					{/if}
					<button
						type="submit"
						disabled={loading}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
						>{loading ? 'Redirecting…' : 'Connect Mastodon'}</button
					>
				</form>
			{/if}
		</div>
	</div>
{/if}

<ConfirmDialog
	open={pendingDisconnect !== null}
	idPrefix="disconnect-dialog"
	title={`Disconnect ${pendingDisconnect?.label ?? 'account'}?`}
	body="Scheduled posts are removed — any drafts still waiting come back to your Drafts tab. Published history stays in Posts, and reconnecting restores the same account."
	confirmLabel="Disconnect"
	busy={disconnectBusy}
	onConfirm={() => void confirmDisconnect()}
	onCancel={() => (pendingDisconnect = null)}
/>
