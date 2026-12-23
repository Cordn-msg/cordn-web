/**
 * Whether this page can open a websocket to `url` at all.
 *
 * Browsers block `ws://` from an HTTPS page as mixed content before a socket
 * exists, so such a relay can only ever fail: no handshake, no retry that can
 * succeed, one console error per attempt. Loopback stays usable because local
 * development and local coordinators legitimately run `ws://` there.
 */
export function isRelayUrlReachable(url: string, pageProtocol: string): boolean {
	if (!url.trim().toLowerCase().startsWith('ws://')) return true;
	// HTTP pages (local dev, self-hosted over LAN) are not restricted.
	if (pageProtocol !== 'https:') return true;
	let hostname: string;
	try {
		hostname = new URL(url.trim()).hostname;
	} catch {
		// Malformed: let the connection layer report it as it always has.
		return true;
	}
	return (
		hostname === 'localhost' ||
		hostname.endsWith('.localhost') ||
		hostname === '127.0.0.1' ||
		hostname === '::1' ||
		hostname === '[::1]'
	);
}

/** {@link isRelayUrlReachable} against the current page (no filtering off-browser). */
export function isRelayReachableHere(url: string): boolean {
	const protocol = typeof location === 'undefined' ? '' : location.protocol;
	return isRelayUrlReachable(url, protocol);
}

/**
 * Whether a relay URL from a remote source (a published kind:10002 relay list,
 * a coordinator hint, SDK discovery) is safe to connect to: not loopback, not a
 * private/LAN address, not a local hostname. A published list must not make this
 * client probe the reader's own network or localhost services.
 *
 * Local relays the person typed themselves are unaffected — this guards only
 * remote-provided lists.
 */
export function isPublicRelayUrl(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return false;
	}
	if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false;
	// Strip brackets and a trailing root dot so "localhost." can't slip past the checks.
	const hostname = parsed.hostname
		.toLowerCase()
		.replace(/^\[/, '')
		.replace(/\]$/, '')
		.replace(/\.+$/, '');
	if (!hostname) return false;
	if (
		hostname === 'localhost' ||
		hostname.endsWith('.localhost') ||
		hostname.endsWith('.local') ||
		hostname.endsWith('.internal')
	) {
		return false;
	}
	// IPv4 literals: loopback, private, CGNAT, link-local, unspecified, multicast.
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
		const [a, b] = hostname.split('.').map(Number);
		if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
		if (a === 169 && b === 254) return false;
		if (a === 172 && b >= 16 && b <= 31) return false;
		if (a === 192 && b === 168) return false;
		if (a === 100 && b >= 64 && b <= 127) return false;
		return true;
	}
	// IPv6 literals (URL.hostname keeps the brackets, stripped above).
	if (hostname.includes(':')) {
		if (hostname === '::' || hostname === '::1') return false;
		if (/^f[cd][0-9a-f]{2}:/.test(hostname)) return false; // unique-local fc00::/7
		if (/^fe[89ab][0-9a-f]:/.test(hostname)) return false; // link-local fe80::/10
		// IPv4-mapped (::ffff:127.0.0.1 or URL-normalized ::ffff:7f00:1).
		const mapped = hostname.match(/::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
		if (mapped && !isPublicRelayUrl(`wss://${mapped[1]}`)) return false;
		const mappedHex = hostname.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
		if (mappedHex) {
			const hi = parseInt(mappedHex[1], 16);
			const lo = parseInt(mappedHex[2], 16);
			const v4 = `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
			if (!isPublicRelayUrl(`wss://${v4}`)) return false;
		}
	}
	return true;
}
