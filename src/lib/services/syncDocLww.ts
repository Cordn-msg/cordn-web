/**
 * Shared LWW stamps for the Staircase sync documents (read marks, emoji packs,
 * and later the folder doc). Mirrors `Stamp`/`Lww` in Staircase's ChatFolders:
 * `[value, atSeconds, by]`, compared by `at` then `by`, with the earlier
 * value winning a dead tie.
 */
export interface Stamp {
	at: number;
	by: string;
}

export interface Lww<T> {
	value: T;
	stamp: Stamp;
}

function compareStamp(a: Stamp, b: Stamp): number {
	return a.at - b.at || (a.by < b.by ? -1 : a.by > b.by ? 1 : 0);
}

/** The newer of two values; ours on a dead tie, so merging with itself changes nothing. */
export function pickNewer<T>(own: Lww<T>, other: Lww<T>): Lww<T> {
	return compareStamp(other.stamp, own.stamp) > 0 ? other : own;
}

export function nextStamp(nowSeconds: number, highestAt: number, by: string): Stamp {
	return { at: Math.max(nowSeconds, highestAt + 1), by };
}

function primitiveContent(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	if (typeof value === 'boolean') return String(value);
	return null;
}

function integerValue(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

export function readStamp(value: unknown, index = 1): Stamp | null {
	if (!Array.isArray(value)) return null;
	const at = integerValue(value[index]);
	if (at === null) return null;
	const by = primitiveContent(value[index + 1]) ?? '';
	return { at, by };
}

export function readLwwString(value: unknown): Lww<string> | null {
	if (!Array.isArray(value)) return null;
	const content = primitiveContent(value[0]);
	if (content === null) return null;
	const stamp = readStamp(value, 1);
	if (!stamp) return null;
	return { value: content, stamp };
}

export function readLwwBool(value: unknown): Lww<boolean> | null {
	if (!Array.isArray(value)) return null;
	if (typeof value[0] !== 'boolean') return null;
	const stamp = readStamp(value, 1);
	if (!stamp) return null;
	return { value: value[0], stamp };
}

let cachedDeviceTag = '';

/**
 * This install's tie-break tag: 4 random bytes hex, persisted locally and never
 * published outside a sealed document. Mirrors `ChatFolders.randomDeviceTag`.
 */
export function syncDeviceTag(): string {
	if (cachedDeviceTag) return cachedDeviceTag;
	try {
		const existing = globalThis.localStorage?.getItem('cordn.sync.deviceTag');
		if (existing && /^[0-9a-f]{8}$/i.test(existing)) {
			cachedDeviceTag = existing.toLowerCase();
			return cachedDeviceTag;
		}
	} catch {
		/* storage blocked: fall through to a session tag */
	}
	const bytes = crypto.getRandomValues(new Uint8Array(4));
	cachedDeviceTag = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
	try {
		globalThis.localStorage?.setItem('cordn.sync.deviceTag', cachedDeviceTag);
	} catch {
		/* best-effort persistence */
	}
	return cachedDeviceTag;
}
