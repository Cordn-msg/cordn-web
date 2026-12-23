import { describe, expect, test } from 'vitest';
import { isPublicRelayUrl, isRelayUrlReachable } from './relayUrl';

describe('isRelayUrlReachable', () => {
	test('wss works everywhere', () => {
		expect(isRelayUrlReachable('wss://relay.example', 'https:')).toBe(true);
		expect(isRelayUrlReachable('wss://relay.example', 'http:')).toBe(true);
	});

	test('ws on an https page is only reachable on loopback', () => {
		expect(isRelayUrlReachable('ws://newlay:7777', 'https:')).toBe(false);
		expect(isRelayUrlReachable('ws://192.168.1.10:7777', 'https:')).toBe(false);
		expect(isRelayUrlReachable('ws://localhost:7777', 'https:')).toBe(true);
		expect(isRelayUrlReachable('ws://relay.localhost:7777', 'https:')).toBe(true);
		expect(isRelayUrlReachable('ws://127.0.0.1:2147', 'https:')).toBe(true);
		expect(isRelayUrlReachable('ws://[::1]:2147', 'https:')).toBe(true);
	});

	test('ws on an http page stays reachable (local dev, LAN coordinators)', () => {
		expect(isRelayUrlReachable('ws://newlay:7777', 'http:')).toBe(true);
		expect(isRelayUrlReachable('ws://127.0.0.1:2147', 'http:')).toBe(true);
	});

	test('a malformed ws url is left to the connection layer', () => {
		expect(isRelayUrlReachable('ws://', 'https:')).toBe(true);
	});
});

describe('isPublicRelayUrl', () => {
	test('accepts public wss hosts', () => {
		expect(isPublicRelayUrl('wss://relay.example.com')).toBe(true);
		expect(isPublicRelayUrl('wss://198.51.100.10')).toBe(true);
		expect(isPublicRelayUrl('wss://[2606:4700:4700::1111]')).toBe(true);
	});

	test('rejects loopback, private, link-local and local hostnames', () => {
		for (const url of [
			'ws://localhost:7777',
			'wss://localhost.',
			'wss://relay.localhost',
			'wss://box.local',
			'wss://service.internal',
			'wss://127.0.0.1',
			'wss://10.0.0.5',
			'wss://172.20.1.2',
			'wss://192.168.1.9',
			'wss://169.254.1.1',
			'wss://100.64.0.1',
			'wss://[::1]',
			'wss://[fd00::1]',
			'wss://[fe80::1]',
			'wss://[::ffff:127.0.0.1]'
		]) {
			expect(isPublicRelayUrl(url), url).toBe(false);
		}
	});

	test('rejects non-websocket and malformed URLs', () => {
		expect(isPublicRelayUrl('https://relay.example.com')).toBe(false);
		expect(isPublicRelayUrl('not a url')).toBe(false);
	});
});
