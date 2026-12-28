<script lang="ts">
	import ChatMobileSidebarButton from '$lib/components/chat/ChatMobileSidebarButton.svelte';
	import * as Card from '$lib/components/ui/card';
	import { Button } from '$lib/components/ui/button';
	import CoordinatorAddForm from '$lib/components/chat/CoordinatorAddForm.svelte';
	import CoordinatorDistributionCard from '$lib/components/chat/CoordinatorDistributionCard.svelte';
	import CoordinatorCard, {
		type CoordinatorCardEntry
	} from '$lib/components/chat/CoordinatorCard.svelte';
	import {
		getChatCoordinator,
		getCoordinatorColor,
		listKnownCoordinatorKeys,
		upsertChatCoordinator
	} from '$lib/services/chatCoordinators.svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { DEFAULT_CHAT_COORDINATOR_PUBKEY } from '$lib/constants/chat';
	import Bolt from '@lucide/svelte/icons/bolt';
	import KeyRound from '@lucide/svelte/icons/key-round';
	import Plus from '@lucide/svelte/icons/plus';
	import Server from '@lucide/svelte/icons/server';

	const knownCoordinatorKeys = $derived.by(() => listKnownCoordinatorKeys());
	const coordinatorEntries = $derived.by<CoordinatorCardEntry[]>(() =>
		knownCoordinatorKeys.map((pubkey) => {
			const saved = getChatCoordinator(pubkey);
			return {
				pubkey,
				color: getCoordinatorColor(saved ?? { pubkey, color: undefined }),
				relays: saved?.relays ?? [],
				isDefault: saved?.isDefault ?? false,
				lastUsedAt: saved?.lastUsedAt
			};
		})
	);

	function addDefaultCoordinator() {
		upsertChatCoordinator({
			pubkey: DEFAULT_CHAT_COORDINATOR_PUBKEY,
			label: 'Default coordinator',
			isDefault: true
		});
	}
</script>

<svelte:head>
	<meta name="description" content="Coordinator hub for Cordn chat." />
</svelte:head>

<div class="flex h-full min-h-0 flex-col bg-background text-foreground">
	<header class="border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:px-6">
		<div class="flex items-center gap-3">
			<ChatMobileSidebarButton />
			<div
				class="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card"
			>
				<Server class="size-4" />
			</div>
			<div class="min-w-0">
				<h1 class="text-lg font-semibold tracking-tight">Coordinators</h1>
				<p class="truncate text-sm text-muted-foreground">
					Manage coordinator profiles, defaults, and relays.
				</p>
			</div>
		</div>
	</header>

	<div class="flex-1 overflow-y-auto px-4 py-6 md:px-6 md:py-8">
		<div class="mx-auto max-w-6xl space-y-6">
			<div class="mx-auto w-full max-w-2xl">
				{#key page.url.searchParams.get('c')}
					<CoordinatorAddForm />
				{/key}
			</div>

			<CoordinatorDistributionCard />

			<Card.Root>
				<Card.Header>
					<Card.Title>Known coordinators</Card.Title>
					<Card.Description>
						Coordinator pubkeys referenced by saved profiles, groups, or published key packages.
					</Card.Description>
				</Card.Header>
				<Card.Content>
					<div class="grid gap-4 lg:grid-cols-2">
						{#if coordinatorEntries.length === 0}
							<button
								type="button"
								onclick={addDefaultCoordinator}
								class="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border px-4 py-10 text-center text-muted-foreground transition-colors hover:border-primary/50 hover:bg-muted/40 hover:text-foreground lg:col-span-2"
							>
								<span
									class="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-border"
								>
									<Plus class="size-6" />
								</span>
								<span class="space-y-1">
									<span class="block text-sm font-medium text-foreground"
										>Add default coordinator</span
									>
									<span class="block text-xs"
										>Start with the recommended coordinator so others can invite you.</span
									>
								</span>
							</button>
						{:else}
							{#each coordinatorEntries as coordinator (coordinator.pubkey)}
								<CoordinatorCard {coordinator} />
							{/each}
						{/if}
					</div>
				</Card.Content>
				<Card.Footer class="flex-wrap justify-between gap-3 border-t border-border pt-6">
					<p class="text-sm text-muted-foreground">
						Coordinators are the primary operational boundary for Cordn groups, key packages, and
						invitations.
					</p>
					<div class="flex gap-2">
						<Button href={resolve('/chat/create-group')} variant="outline">
							<Bolt class="mr-2 size-4" />
							Create group
						</Button>
						<Button href={resolve('/chat/config/key-packages')} variant="outline">
							<KeyRound class="mr-2 size-4" />
							Key packages
						</Button>
					</div>
				</Card.Footer>
			</Card.Root>
		</div>
	</div>
</div>
