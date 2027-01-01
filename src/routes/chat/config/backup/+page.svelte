<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import * as Card from '$lib/components/ui/card';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';
	import { Switch } from '$lib/components/ui/switch';
	import { Spinner } from '$lib/components/ui/spinner';
	import ChatMobileSidebarButton from '$lib/components/chat/ChatMobileSidebarButton.svelte';
	import AccountLoginDialog from '$lib/components/AccountLoginDialog.svelte';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import {
		exportClientData,
		importClientData,
		readBackupLock,
		CrossAccountRestoreError,
		type ImportResult
	} from '$lib/services/chatBackup.svelte';
	import { ensureGroupsLoaded, listChatGroups } from '$lib/services/chatGroups.svelte';
	import { markBackupConfirmed } from '$lib/services/onboarding.svelte';
	import {
		refreshStoragePersistence,
		requestPersistentStorage,
		storagePersistenceStore
	} from '$lib/services/storagePersistence.svelte';
	import { onMount } from 'svelte';
	import HardDrive from '@lucide/svelte/icons/hard-drive';
	import { toast } from 'svelte-sonner';
	import { nip19 } from 'nostr-tools';
	import { isNativePlatform, saveBlob } from '$lib/services/nativeShims';
	import Download from '@lucide/svelte/icons/download';
	import Upload from '@lucide/svelte/icons/upload';
	import DatabaseBackup from '@lucide/svelte/icons/database-backup';
	import ShieldAlert from '@lucide/svelte/icons/shield-alert';

	let tab = $state<'backup' | 'restore'>(
		page.url.searchParams.get('tab') === 'restore' ? 'restore' : 'backup'
	);

	let exporting = $state(false);
	let importing = $state(false);
	let importResult = $state<ImportResult | null>(null);

	// Export controls
	let exportMessages = $state(true);
	let exportEncrypted = $state(true);
	let exportPassphrase = $state('');
	let exportSigner = $state(false);
	// Switching to a signer without NIP-44 must not leave the hidden switch
	// locking export to a signer that cannot seal it.
	const signerLockActive = $derived(
		exportEncrypted && exportSigner && Boolean($activeAccount?.nip44)
	);

	// Import controls
	let importEncrypted = $state(true);
	let importPassphrase = $state('');
	let importSignerLock = $state(false);
	let importLockPubkey = $state('');
	let importFile = $state<File | null>(null);
	let confirmOpen = $state(false);
	// Set when import was blocked because the active pubkey isn't in the backup;
	// drives the cross-account warning variant of the confirm dialog.
	let crossAccount = $state<CrossAccountRestoreError | null>(null);

	const groupCount = $derived(listChatGroups().length);

	onMount(() => void refreshStoragePersistence());

	let requestingStorage = $state(false);
	async function askPersistentStorage() {
		requestingStorage = true;
		try {
			const granted = await requestPersistentStorage();
			toast.success(
				granted
					? 'This browser will keep your data'
					: 'The browser did not grant persistent storage'
			);
		} finally {
			requestingStorage = false;
		}
	}

	async function downloadBlob(payload: string): Promise<boolean> {
		const pubkey = $activeAccount?.pubkey ?? 'account';
		const date = new Date().toISOString().slice(0, 10);
		const filename = `cordn-backup-${pubkey.slice(0, 8)}-${date}.json`;
		// String, not Blob: native streams the text to the save-picker without base64 re-encoding
		// (the Blob path was the OOM crash on Android); web wraps it in a Blob internally.
		return saveBlob(payload, filename, 'application/json');
	}

	async function handleExport() {
		if (!$activeAccount) return;
		const pubkey = $activeAccount.pubkey;
		if (exportEncrypted && !signerLockActive && !exportPassphrase) {
			toast.error('Enter a passphrase to encrypt the backup');
			return;
		}
		exporting = true;
		// Yield one paint frame so the spinner renders before the (now off-thread)
		// crypto kicks off. Without this the worker postMessage would still let the
		// spinner paint, but the explicit yield removes any doubt on slow devices.
		await new Promise((resolve) => setTimeout(resolve));
		try {
			const payload = await exportClientData({
				includeMessages: exportMessages,
				passphrase: exportEncrypted && !signerLockActive ? exportPassphrase : null,
				signerLock: signerLockActive
			});
			const saved = await downloadBlob(payload);
			if (!saved) {
				// saveBlob rejected (user cancelled the Save-as picker, or the write failed). Web's
				// anchor path always succeeds, so this is effectively native-only.
				toast.error('Backup was not saved.');
			} else {
				// The file carries the account key, so the chat-home prompt can stop asking.
				markBackupConfirmed(pubkey);
				const detail = `${exportEncrypted ? (signerLockActive ? ' (locked to signer)' : ' (encrypted)') : ''}${exportMessages ? '' : ', messages excluded'}`;
				toast.success(isNativePlatform() ? `Backup saved${detail}` : `Backup created${detail}`);
			}
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Export failed');
		} finally {
			exporting = false;
		}
	}

	async function onFileChosen(event: Event) {
		const target = event.target as HTMLInputElement;
		importFile = target.files?.[0] ?? null;
		importResult = null;
		importSignerLock = false;
		importLockPubkey = '';
		if (!importFile) {
			return;
		}
		const file = importFile;
		const lock = await readBackupLock(file);
		if (importFile !== file) return;
		if (lock.kind === 'nip44') {
			importEncrypted = true;
			importSignerLock = true;
			importLockPubkey = lock.pubkey;
		} else if (lock.kind === 'passphrase') {
			importEncrypted = true;
		} else {
			importEncrypted = false;
		}
	}

	async function runImport(confirmCrossAccount = false) {
		if (!importFile) return;
		if (importEncrypted && !importSignerLock && !importPassphrase) {
			toast.error('Enter the backup passphrase');
			return;
		}
		importing = true;
		// See handleExport: yield a paint frame so the spinner renders first.
		await new Promise((resolve) => setTimeout(resolve));
		try {
			importResult = await importClientData(importFile, {
				passphrase: importEncrypted && !importSignerLock ? importPassphrase : null,
				confirmCrossAccount
			});
			crossAccount = null;
			confirmOpen = false;
			await ensureGroupsLoaded();
			toast.success(
				`Restored ${importResult.groups} group${importResult.groups === 1 ? '' : 's'}, ${importResult.accounts} account(s)`
			);
		} catch (error) {
			if (error instanceof CrossAccountRestoreError) {
				// Surface the mismatch in the existing dialog instead of toasting;
				// the user must explicitly confirm the identity switch.
				crossAccount = error;
				confirmOpen = true;
			} else {
				importResult = null;
				toast.error(error instanceof Error ? error.message : 'Import failed');
			}
		} finally {
			importing = false;
		}
	}

	const activeNpub = $derived(
		crossAccount ? nip19.npubEncode(crossAccount.activePubkey).slice(0, 16) : ''
	);
	const backupNpub = $derived(
		crossAccount && crossAccount.backupPubkeys[0]
			? nip19.npubEncode(crossAccount.backupPubkeys[0]).slice(0, 16)
			: ''
	);
</script>

<svelte:head>
	<meta
		name="description"
		content="Export and import local Cordn client data — accounts, MLS group secrets, and coordinators."
	/>
</svelte:head>

<div class="flex h-full min-h-0 flex-col bg-background text-foreground">
	<header class="border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:px-6">
		<div class="flex items-center gap-3">
			<ChatMobileSidebarButton />
			<div
				class="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card"
			>
				<DatabaseBackup class="size-4" />
			</div>
			<div class="min-w-0">
				<h1 class="text-lg font-semibold tracking-tight">Backup & recovery</h1>
				<p class="truncate text-sm text-muted-foreground">
					Export your account, group secrets, and coordinators for recovery.
				</p>
			</div>
		</div>
	</header>

	<div class="flex-1 overflow-y-auto px-4 py-6 md:px-6 md:py-8">
		<div class="mx-auto grid max-w-3xl gap-6">
			{#if !$activeAccount}
				<Card.Root>
					<Card.Header>
						<Card.Title>Log in required</Card.Title>
						<Card.Description
							>Backups are scoped to the active account. Log in to continue.</Card.Description
						>
					</Card.Header>
					<Card.Content>
						<div class="space-y-3">
							<p class="text-sm text-muted-foreground">
								Your private keys, group secrets, and coordinators back up against the active
								identity.
							</p>
							<AccountLoginDialog />
						</div>
					</Card.Content>
				</Card.Root>
			{:else}
				<!-- Tab navigation -->
				<div class="flex space-x-1 rounded-lg bg-muted p-1">
					<button
						class="flex-1 rounded-md px-3 py-2 text-sm font-medium transition-colors {tab ===
						'backup'
							? 'bg-background shadow-sm'
							: 'hover:bg-muted-foreground/10'}"
						onclick={() => (tab = 'backup')}
					>
						Backup
					</button>
					<button
						class="flex-1 rounded-md px-3 py-2 text-sm font-medium transition-colors {tab ===
						'restore'
							? 'bg-background shadow-sm'
							: 'hover:bg-muted-foreground/10'}"
						onclick={() => (tab = 'restore')}
					>
						Restore
					</button>
				</div>

				<Card.Root>
					<Card.Header>
						<Card.Title>Device storage</Card.Title>
						<Card.Description>
							{#if storagePersistenceStore.persisted === true}
								This browser has granted persistent storage, so your local chats and keys are less
								likely to be cleared when space runs low.
							{:else if storagePersistenceStore.supported === false}
								This browser does not report storage persistence. Keep a backup to be safe.
							{:else}
								The browser may clear Cordn's local data when storage runs low. Back up your
								account, or ask the browser to keep it.
							{/if}
						</Card.Description>
					</Card.Header>
					{#if storagePersistenceStore.persisted !== true && storagePersistenceStore.supported !== false}
						<Card.Content>
							<Button variant="outline" onclick={askPersistentStorage} disabled={requestingStorage}>
								{#if requestingStorage}
									<Spinner class="mr-2 size-4" />
								{:else}
									<HardDrive class="mr-2 size-4" />
								{/if}
								Ask browser to keep data
							</Button>
						</Card.Content>
					{/if}
				</Card.Root>

				{#if tab === 'backup'}
					<Card.Root>
						<Card.Header>
							<Card.Title>Export backup</Card.Title>
							<Card.Description>
								Includes the active account's private keys, {groupCount}
								group{groupCount === 1 ? '' : 's'} with MLS secrets, and saved coordinators.
							</Card.Description>
						</Card.Header>
						<Card.Content class="space-y-4">
							<div class="flex items-center justify-between rounded-lg border border-border p-3">
								<div>
									<p class="text-sm font-medium">Encrypt with passphrase</p>
									<p class="text-xs text-muted-foreground">
										Strongly recommended — the file contains private keys.
									</p>
								</div>
								<Switch bind:checked={exportEncrypted} />
							</div>

							{#if exportEncrypted}
								{#if $activeAccount?.nip44}
									<div
										class="flex items-center justify-between rounded-lg border border-border p-3"
									>
										<div>
											<p class="text-sm font-medium">Lock with this account's signer</p>
											<p class="text-xs text-muted-foreground">
												Opens with the same account's signer on either client — no passphrase to
												remember.
											</p>
										</div>
										<Switch bind:checked={exportSigner} />
									</div>
								{/if}
								{#if !signerLockActive}
									<div class="space-y-2">
										<Label for="export-passphrase">Passphrase</Label>
										<Input
											id="export-passphrase"
											type="password"
											bind:value={exportPassphrase}
											placeholder="Choose a strong passphrase"
											autocomplete="new-password"
										/>
										<p class="text-xs text-muted-foreground">
											Use at least 8 characters; longer is better. There is no recovery if you
											forget it.
										</p>
									</div>
								{/if}
							{/if}

							<div class="flex items-center justify-between rounded-lg border border-border p-3">
								<div>
									<p class="text-sm font-medium">Include message history</p>
									<p class="text-xs text-muted-foreground">
										Off exports only group secrets; messages re-stream on restore.
									</p>
								</div>
								<Switch bind:checked={exportMessages} />
							</div>

							<Button onclick={handleExport} disabled={exporting} class="w-full">
								{#if exporting}
									<Spinner class="mr-2 size-4" />
									Exporting…
								{:else}
									<Download class="mr-2 size-4" />
									Export backup
								{/if}
							</Button>
						</Card.Content>
					</Card.Root>
				{:else}
					<Card.Root>
						<Card.Header>
							<Card.Title>Restore backup</Card.Title>
							<Card.Description>
								Import a backup file. Groups you do not already have are added; existing groups are
								left as they are. Accounts already present on this device (same pubkey) keep their
								working sign-in method; the backup only adds identities not yet here.
							</Card.Description>
						</Card.Header>
						<Card.Content class="space-y-4">
							<div class="space-y-2">
								<Label for="import-file">Backup file</Label>
								<Input
									id="import-file"
									type="file"
									accept="application/json,.json"
									onchange={onFileChosen}
								/>
							</div>

							<div class="flex items-center justify-between rounded-lg border border-border p-3">
								<div>
									<p class="text-sm font-medium">Encrypted backup</p>
									<p class="text-xs text-muted-foreground">
										Turn off if the file was exported without a passphrase.
									</p>
								</div>
								<Switch bind:checked={importEncrypted} />
							</div>

							{#if importSignerLock}
								<p class="text-sm text-muted-foreground">
									Locked to signer
									<span class="font-mono">{importLockPubkey.slice(0, 16)}…</span> — sign in as that account
									to restore.
								</p>
							{:else if importEncrypted}
								<div class="space-y-2">
									<Label for="import-passphrase">Passphrase</Label>
									<Input
										id="import-passphrase"
										type="password"
										bind:value={importPassphrase}
										placeholder="Backup passphrase"
										autocomplete="off"
									/>
								</div>
							{/if}

							<Button
								onclick={() => {
									crossAccount = null;
									confirmOpen = true;
								}}
								disabled={!importFile || importing}
								variant="secondary"
								class="w-full"
							>
								{#if importing}
									<Spinner class="mr-2 size-4" />
									Restoring…
								{:else}
									<Upload class="mr-2 size-4" />
									Restore backup
								{/if}
							</Button>

							{#if importResult}
								<p class="text-sm text-muted-foreground">
									Restored {importResult.groups} group{importResult.groups === 1 ? '' : 's'}, {importResult.accounts}
									account(s), {importResult.coordinators}
									coordinator(s).
								</p>
							{/if}
						</Card.Content>
					</Card.Root>
				{/if}

				<div
					class="flex gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-amber-200"
				>
					<ShieldAlert class="size-5 shrink-0" />
					<div class="space-y-1">
						<p class="font-medium">Keep backups safe</p>
						<p class="text-muted-foreground">
							An unencrypted backup, or anyone with the passphrase, fully controls your identity and
							can read all group history. The file also carries your multi-device connection key
							(when multi-device is on) and your last-resort key package (when held), which let
							another install open invitations sent to you. Store it like a private key.
						</p>
					</div>
				</div>
			{/if}

			<div class="text-center">
				<a href={resolve('/chat/config')} class="text-sm text-muted-foreground hover:underline">
					Back to config
				</a>
			</div>
		</div>
	</div>
</div>

{#snippet stillInUseNote()}
	<div class="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
		<p>
			If the app this backup came from is still running with this account and isn't linked as a
			device, running both can break chats. If it's still active, cancel and link instead.
		</p>
		<Button
			variant="outline"
			size="sm"
			class="mt-2 w-full"
			href={resolve('/chat/config/multi-device')}
			onclick={() => (confirmOpen = false)}
		>
			Open Multi-device linking
		</Button>
	</div>
{/snippet}

<Dialog.Root bind:open={confirmOpen}>
	<Dialog.Content class="sm:max-w-[425px]">
		{#if crossAccount}
			<Dialog.Header>
				<Dialog.Title>Different account detected</Dialog.Title>
				<Dialog.Description>
					You are logged in as <span class="font-mono">{activeNpub}…</span> but this backup belongs
					to <span class="font-mono">{backupNpub}…</span>. Restoring it will switch your active
					account. Your current account is preserved — switch back anytime from the account menu.
				</Dialog.Description>
			</Dialog.Header>
			{@render stillInUseNote()}
			<div class="flex justify-end gap-2 pt-4">
				<Button variant="outline" onclick={() => (confirmOpen = false)}>Cancel</Button>
				<Button variant="destructive" disabled={importing} onclick={() => runImport(true)}>
					Switch account &amp; restore
				</Button>
			</div>
		{:else}
			<Dialog.Header>
				<Dialog.Title>Restore this backup?</Dialog.Title>
				<Dialog.Description>
					This activates the backup's account (using the local sign-in method if that identity is
					already on this device) and adds its groups and coordinators. Existing groups are left as
					they are.
				</Dialog.Description>
			</Dialog.Header>
			{@render stillInUseNote()}
			<div class="flex justify-end gap-2 pt-4">
				<Button variant="outline" onclick={() => (confirmOpen = false)}>Cancel</Button>
				<Button disabled={importing} onclick={() => runImport(false)}>Restore</Button>
			</div>
		{/if}
	</Dialog.Content>
</Dialog.Root>
