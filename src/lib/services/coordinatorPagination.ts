import { MAX_COORDINATOR_ACKS_PER_REQUEST, MAX_COORDINATOR_GROUPS_PER_REQUEST } from '@cordn/core';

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

type PageInput = { limit?: number };

/** Follow self-contained continuations, exposing one bounded page at a time. */
export async function forEachCoordinatorPage<
	TInput extends PageInput,
	TResult extends { next?: TInput },
	TItem
>(
	input: TInput,
	invoke: (input: TInput) => Promise<TResult>,
	select: (result: TResult) => TItem[],
	consume: (items: TItem[]) => void | Promise<void>,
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
		await consume(select(result));
		if (!result.next) return;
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
