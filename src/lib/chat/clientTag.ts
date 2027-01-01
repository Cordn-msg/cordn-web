/**
 * NIP-89-style `["client", "<name>", "<version>"]` tag on the inner envelope of a
 * message a person sends — Staircase's `ClientTag` convention.
 *
 * It sits inside the MLS payload: group members decrypt and see it, a coordinator
 * never does. It says the client and its version and nothing about the device (no
 * operating system, no platform). Readers find the tags they need by name and
 * ignore this one, so untagged readers render tagged messages unchanged.
 */

export const CLIENT_TAG_NAME = 'client';
export const CORDN_CLIENT_NAME = 'cordn-web';
export const STAIRCASE_CLIENT_NAME = 'staircase';
/** What `findClientInfo` keeps of a name or version: another member's words drawn on one line. */
const MAX_FIELD_LENGTH = 40;

export interface ClientTagInfo {
	name: string;
	version?: string;
	/** One-line label: `Staircase 0.1.57` for Staircase, another client's name as sent (`cordn-web 1.4.0`). */
	label: string;
}

/** This app's tag; a host with no version string sends the name alone. */
export function cordnClientTag(version: string | undefined): string[] {
	const v = version?.trim();
	return v ? [CLIENT_TAG_NAME, CORDN_CLIENT_NAME, v] : [CLIENT_TAG_NAME, CORDN_CLIENT_NAME];
}

/**
 * `tags` with `tag` as their one client tag, at the end; unchanged when `tag` is
 * null (opt-out). When stamping, any `client` tag already present is dropped
 * first: a message is sent by one client, and tags carried over from another
 * message must not bring that message's client along.
 */
export function stampClientTag(tags: string[][], tag: readonly string[] | null): string[][] {
	if (!tag) return tags;
	return [...tags.filter((t) => t[0] !== CLIENT_TAG_NAME), [...tag]];
}

function cleanField(value: string | undefined): string | undefined {
	const cleaned = Array.from(value ?? '')
		.filter((ch) => {
			const code = ch.codePointAt(0) ?? 0;
			const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
			const isWhitespaceExceptSpace = ch !== ' ' && ch.trim() === '';
			return !isControl && !isWhitespaceExceptSpace;
		})
		.join('')
		.trim()
		.slice(0, MAX_FIELD_LENGTH)
		.trim();
	return cleaned || undefined;
}

/** The client `tags` name, or null where they name none (an older build, or a client that opted out). */
export function findClientInfo(tags: readonly string[][] | undefined): ClientTagInfo | null {
	const tag = tags?.find((t) => t[0] === CLIENT_TAG_NAME);
	if (!tag) return null;
	const name = cleanField(tag[1]);
	if (!name) return null;
	const version = cleanField(tag[2]);
	const displayName = name === STAIRCASE_CLIENT_NAME ? 'Staircase' : name;
	return {
		name,
		...(version ? { version } : {}),
		label: version ? `${displayName} ${version}` : displayName
	};
}
