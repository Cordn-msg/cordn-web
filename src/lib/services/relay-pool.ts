import { RelayGroup, RelayPool } from 'applesauce-relay';

// Create a single relay pool instance for the entire application
export const relayPool = new RelayPool();

/**
 * Completion rule for the app's one-off `relayPool.request()` calls. applesauce
 * v7 waits until the relays go quiet (up to a 15s cap) before completing, which
 * our short per-request timeouts would turn into timeouts instead of answers;
 * this is v6's rule — 5s after the first EOSE.
 */
export const requestCompletion = RelayGroup.completeAfterFirstRelay(5_000);

export const defaultRelays = [
	'wss://relay.contextvm.org',
	'wss://relay2.contextvm.org',
	'wss://relay.primal.net'
];

export const commonRelays = [
	'wss://relay.nostr.net',
	'wss://relay.ditto.pub/',
	'wss://nos.lol',
	'wss://nostr.mom',
	'wss://relay.primal.net'
];

export const metadataRelays = [
	'wss://nos.lol',
	'wss://relay.ditto.pub/',
	'wss://relay.primal.net',
	'wss://relay.nostr.net',
	'wss://profiles.nostr1.com/',
	'wss://nostr.wine'
];
