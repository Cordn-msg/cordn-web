<script lang="ts">
	import { resolve } from '$app/paths';
	import ChatMobileSidebarButton from '$lib/components/chat/ChatMobileSidebarButton.svelte';
	import {
		getEnterKeyMode,
		setEnterKeyMode,
		enterKeySends,
		getShowReactionMarkers,
		setShowReactionMarkers,
		getCollapseLongMessages,
		setCollapseLongMessages,
		getRenderNostrEmbeds,
		setRenderNostrEmbeds,
		getSendClientTag,
		setSendClientTag,
		type EnterKeyMode
	} from '$lib/services/chatComposerSettings.svelte';
	import { Switch } from '$lib/components/ui/switch';
	import { Input } from '$lib/components/ui/input';
	import { Button } from '$lib/components/ui/button';
	import { DEFAULT_CALL_SERVICE } from '$lib/chat/calls';
	import { getChatCallService, setChatCallService } from '$lib/services/chatCalls.svelte';
	import { errorMessage } from '$lib/utils';
	import Keyboard from '@lucide/svelte/icons/keyboard';
	import Check from '@lucide/svelte/icons/check';

	const options: { mode: EnterKeyMode; label: string; desc: string }[] = [
		{
			mode: 'auto',
			label: 'Automatic (recommended)',
			desc: 'Enter sends on devices with a keyboard and inserts a new line on touch devices.'
		},
		{
			mode: 'send',
			label: 'Enter always sends',
			desc: 'Shift+Enter inserts a new line, everywhere.'
		},
		{
			mode: 'newline',
			label: 'Enter inserts a new line',
			desc: 'Send with Ctrl+Enter (⌘ on Mac) or the send button.'
		}
	];

	let mode = $state(getEnterKeyMode());

	function pick(next: EnterKeyMode) {
		mode = next;
		setEnterKeyMode(next);
	}

	// Shows what 'auto' currently resolves to on this device so the default
	// isn't a black box. Reads the reactive module state — updates live.
	const deviceSends = $derived(enterKeySends());

	const clientSemver = typeof __APP_SEMVER__ === 'string' ? __APP_SEMVER__ : '';

	let callService = $state(getChatCallService());
	let callServiceError = $state('');

	function saveCallService() {
		try {
			setChatCallService(callService);
			// Read back so the field shows what was stored: trimmed, or the default when blank.
			callService = getChatCallService();
			callServiceError = '';
		} catch (error) {
			callServiceError = errorMessage(error);
		}
	}
</script>

<svelte:head>
	<meta
		name="description"
		content="Configure how the Enter key behaves and what the message timeline shows."
	/>
</svelte:head>

<div class="flex h-full min-h-0 flex-col bg-background text-foreground">
	<header
		class="flex items-center gap-3 border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:px-6"
	>
		<ChatMobileSidebarButton />
		<div class="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card">
			<Keyboard class="size-4" />
		</div>
		<div class="min-w-0">
			<h1 class="text-lg font-semibold tracking-tight">Chat &amp; calls</h1>
			<p class="truncate text-sm text-muted-foreground">
				How the Enter key behaves, what the timeline shows, and which service mints call tokens.
			</p>
		</div>
	</header>

	<div class="flex-1 overflow-y-auto px-4 py-6 md:px-6 md:py-8">
		<div class="mx-auto grid max-w-3xl gap-6">
			<div class="space-y-3">
				{#each options as option (option.mode)}
					<button
						type="button"
						class="flex w-full items-start gap-3 rounded-2xl border p-4 text-left transition-colors {mode ===
						option.mode
							? 'border-primary bg-primary/5'
							: 'border-border hover:bg-muted/30'}"
						onclick={() => pick(option.mode)}
					>
						<div
							class="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border {mode ===
							option.mode
								? 'border-primary bg-primary text-primary-foreground'
								: 'border-muted-foreground/40'}"
						>
							{#if mode === option.mode}
								<Check class="size-3" />
							{/if}
						</div>
						<div class="min-w-0">
							<p class="font-medium">{option.label}</p>
							<p class="mt-0.5 text-sm text-muted-foreground">{option.desc}</p>
							{#if option.mode === 'auto'}
								<p class="mt-0.5 text-xs text-muted-foreground">
									On this device, Enter currently
									{deviceSends ? 'sends the message' : 'inserts a new line'}.
								</p>
							{/if}
						</div>
					</button>
				{/each}
			</div>

			<div class="flex items-center justify-between gap-4 rounded-2xl border border-border p-4">
				<div class="min-w-0">
					<p class="font-medium">Show reactions in the timeline</p>
					<p class="mt-0.5 text-sm text-muted-foreground">
						Render reactions as timeline rows at the moment they happened, in addition to the chips
						on each message.
					</p>
				</div>
				<Switch checked={getShowReactionMarkers()} onCheckedChange={setShowReactionMarkers} />
			</div>

			<div class="flex items-center justify-between gap-4 rounded-2xl border border-border p-4">
				<div class="min-w-0">
					<p class="font-medium">Collapse long messages</p>
					<p class="mt-0.5 text-sm text-muted-foreground">
						Clamp very long messages and embedded nostr events behind a “Show more” button, keeping
						the chat timeline compact.
					</p>
				</div>
				<Switch checked={getCollapseLongMessages()} onCheckedChange={setCollapseLongMessages} />
			</div>

			<div class="flex items-center justify-between gap-4 rounded-2xl border border-border p-4">
				<div class="min-w-0">
					<p class="font-medium">Render embedded nostr notes</p>
					<p class="mt-0.5 text-sm text-muted-foreground">
						Pasted nostr links (nevent, naddr, note) display as inline cards, loading the note from
						relays. Turn off to keep them as plain text — the ⋯ menu still opens them elsewhere.
					</p>
				</div>
				<Switch checked={getRenderNostrEmbeds()} onCheckedChange={setRenderNostrEmbeds} />
			</div>

			<div class="flex items-center justify-between gap-4 rounded-2xl border border-border p-4">
				<div class="min-w-0">
					<p class="font-medium">Say which app sent my messages</p>
					<p class="mt-0.5 text-sm text-muted-foreground">
						Add a client tag ({clientSemver ? `cordn-web ${clientSemver}` : 'cordn-web'}) inside
						messages you send from now on, so people in your chats can see which app and version
						sent them. Only group members can read it inside the encrypted message — never
						coordinators. Messages already sent or queued stay as they are.
					</p>
				</div>
				<Switch
					checked={getSendClientTag()}
					onCheckedChange={setSendClientTag}
					aria-label="Say which app sent my messages"
				/>
			</div>

			<div class="space-y-2 rounded-2xl border border-border p-4">
				<p class="font-medium">Call service</p>
				<p class="text-sm text-muted-foreground">
					Mints the token for calls you start. Joining always uses the service the caller announced,
					so a different setting never blocks a call.
				</p>
				<div class="flex gap-2">
					<Input
						bind:value={callService}
						placeholder={DEFAULT_CALL_SERVICE}
						aria-label="Call service URL"
						onblur={saveCallService}
						onkeydown={(event) => event.key === 'Enter' && saveCallService()}
					/>
					<Button variant="outline" onclick={saveCallService}>Save</Button>
				</div>
				{#if callServiceError}
					<p class="text-sm text-destructive" role="alert">{callServiceError}</p>
				{:else}
					<p class="text-xs text-muted-foreground">
						Leave blank for {DEFAULT_CALL_SERVICE}. Audio and video stay end-to-end encrypted
						whichever service mints the token.
					</p>
				{/if}
			</div>

			<div class="text-center">
				<a href={resolve('/chat/config')} class="text-sm text-muted-foreground hover:underline">
					Back to settings
				</a>
			</div>
		</div>
	</div>
</div>
