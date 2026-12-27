import { MAX_COORDINATOR_ACKS_PER_REQUEST, MAX_COORDINATOR_GROUPS_PER_REQUEST } from '@cordn/core';
import type { FetchManyGroupMessagesInput, FetchManyGroupMessagesOutput } from '$lib/contracts';

export const DEFAULT_COORDINATOR_PAGE_LIMIT = 100;

function chunk<T>(values: readonly T[], size: number): T[][] {
	const batches: T[][] = [];
	for (let index = 0; index < values.length; index += size) {
		batches.push(values.slice(index, index + size));
	}
	return batches;
}

export function chunkCoordinatorAcks<T>(acks: readonly T[]): T[][] {
	return chunk(acks, MAX_COORDINATOR_ACKS_PER_REQUEST);
}

/** Multi-group reads and subscriptions reject more than this per request. */
export function chunkCoordinatorGroups<T>(groups: readonly T[]): T[][] {
	return chunk(groups, MAX_COORDINATOR_GROUPS_PER_REQUEST);
}

export type FetchedGroupMessageItem = {
	gid: string;
	cursor: number;
	createdAt: number;
	opaqueMessageBase64: string;
};

/**
 * Read all `msg_fetch_many` pages for the input, bounded per page (`limit` + a
 * per-page timeout). Omitting `limit` on the wire makes coordinators return an
 * unpaginated dump under a single 20 s deadline — a guaranteed timeout on long
 * histories. Page failures throw after earlier pages were already delivered to
 * `onPage` (or collected); callers wanting partial progress handle per batch.
 * `maxCursor` stops paging once a page reaches past that cursor (pages are
 * cursor-ordered) and drops any collected rows above it.
 */
export async function fetchGroupMessagesPages(
	client: {
		FetchManyGroupMessages: (
			input: FetchManyGroupMessagesInput,
			options?: { timeout?: number; timeoutDegraded?: boolean }
		) => Promise<FetchManyGroupMessagesOutput>;
	},
	input: FetchManyGroupMessagesInput,
	options: { timeoutMs?: number; timeoutDegraded?: boolean; maxCursor?: number } = {}
): Promise<FetchedGroupMessageItem[]> {
	const out: FetchedGroupMessageItem[] = [];
	await forEachCoordinatorPage<
		FetchManyGroupMessagesInput,
		FetchManyGroupMessagesOutput,
		FetchedGroupMessageItem
	>(
		{ ...input, limit: input.limit ?? DEFAULT_COORDINATOR_PAGE_LIMIT },
		(pageInput) =>
			client.FetchManyGroupMessages(pageInput, {
				timeout: options.timeoutMs ?? 20_000,
				timeoutDegraded: options.timeoutDegraded
			}),
		(result) =>
			result.messages.map((m) => ({
				gid: m.gid,
				cursor: m.cursor,
				createdAt: m.at,
				opaqueMessageBase64: m.msg_64
			})),
		(page) => {
			const max = options.maxCursor;
			out.push(...(max === undefined ? page : page.filter((m) => m.cursor <= max)));
			return !(max !== undefined && page.some((m) => m.cursor >= max));
		},
		'msg_fetch_many'
	);
	return out.sort((a, b) => a.cursor - b.cursor);
}

type PageInput = { limit?: number };

/** Follow self-contained continuations; `consume` returning `false` stops early. */
export async function forEachCoordinatorPage<
	TInput extends PageInput,
	TResult extends { next?: TInput },
	TItem
>(
	input: TInput,
	invoke: (input: TInput) => Promise<TResult>,
	select: (result: TResult) => TItem[],
	consume: (items: TItem[]) => void | boolean | Promise<void | boolean>,
	methodName: string
): Promise<void> {
	let pageInput: TInput = { ...input, limit: input.limit ?? DEFAULT_COORDINATOR_PAGE_LIMIT };
	const seen = new Set<string>();

	while (true) {
		const requestKey = JSON.stringify(pageInput);
		if (seen.has(requestKey)) {
			throw new Error(`Coordinator returned a repeating ${methodName} continuation`);
		}
		seen.add(requestKey);

		const result = await invoke(pageInput);
		const keepGoing = await consume(select(result));
		if (keepGoing === false || !result.next) return;
		pageInput = result.next;
	}
}

/** Snapshot reads merge only after the last page, so absence remains authoritative. */
export async function collectCoordinatorPages<
	TInput extends PageInput,
	TResult extends { next?: TInput },
	TItem
>(
	input: TInput,
	invoke: (input: TInput) => Promise<TResult>,
	select: (result: TResult) => TItem[],
	methodName: string
): Promise<TItem[]> {
	const items: TItem[] = [];
	await forEachCoordinatorPage(
		input,
		invoke,
		select,
		(page) => {
			items.push(...page);
		},
		methodName
	);
	return items;
}
