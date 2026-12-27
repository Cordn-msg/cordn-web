import { describe, expect, test, vi } from 'vitest';
import {
	chunkCoordinatorAcks,
	chunkCoordinatorGroups,
	collectCoordinatorPages,
	fetchGroupMessagesPages,
	forEachCoordinatorPage
} from './coordinatorPagination';

type Input = { cursor?: string; limit?: number };
type Output = { items: number[]; next?: Input };

describe('coordinator pagination', () => {
	test('echoes continuations and collects a complete snapshot', async () => {
		const invoke = vi.fn(async (input: Input): Promise<Output> =>
			input.cursor ? { items: [3, 4] } : { items: [1, 2], next: { cursor: 'opaque', limit: 2 } }
		);

		await expect(
			collectCoordinatorPages<Input, Output, number>(
				{ limit: 2 },
				invoke,
				(page) => page.items,
				'test'
			)
		).resolves.toEqual([1, 2, 3, 4]);
		expect(invoke).toHaveBeenNthCalledWith(1, { limit: 2 });
		expect(invoke).toHaveBeenNthCalledWith(2, { cursor: 'opaque', limit: 2 });
	});

	test('consumes bounded pages without collecting them', async () => {
		const consumed: number[][] = [];
		await forEachCoordinatorPage<Input, Output, number>(
			{},
			async (input: Input): Promise<Output> =>
				input.cursor ? { items: [2] } : { items: [1], next: { cursor: 'next', limit: 100 } },
			(page) => page.items,
			(page) => {
				consumed.push(page);
			},
			'test'
		);
		expect(consumed).toEqual([[1], [2]]);
	});

	test('chunks multi-group and ack requests at the coordinator cap', () => {
		const groups = Array.from({ length: 501 }, (_, index) => ({ gid: `gid-${index}` }));
		const batches = chunkCoordinatorGroups(groups);
		expect(batches.map((batch) => batch.length)).toEqual([500, 1]);
		expect(batches.flat()).toEqual(groups);

		// 501 acks split the same way; one call carries one capped batch.
		const acks = Array.from({ length: 501 }, (_, index) => ({ kp_ref: `kp-${index}`, at: 1 }));
		expect(chunkCoordinatorAcks(acks).map((batch) => batch.length)).toEqual([500, 1]);
	});

	test('rejects a repeating continuation', async () => {
		await expect(
			collectCoordinatorPages<Input, Output, number>(
				{},
				async (): Promise<Output> => ({ items: [], next: { cursor: 'same', limit: 100 } }),
				(page) => page.items,
				'test'
			)
		).rejects.toThrow('repeating test continuation');
	});

	test('fetchGroupMessagesPages always sends a bounded limit and follows continuation pages', async () => {
		const invoke = vi
			.fn()
			.mockResolvedValueOnce({
				messages: [{ gid: 'g', cursor: 2, at: 20, msg_64: 'b' }],
				next: { groups: [{ gid: 'g', after: 2 }], limit: 100 }
			})
			.mockResolvedValueOnce({ messages: [{ gid: 'g', cursor: 1, at: 10, msg_64: 'a' }] });

		const result = await fetchGroupMessagesPages(
			{ FetchManyGroupMessages: invoke },
			{ groups: [{ gid: 'g' }] }
		);

		expect(invoke.mock.calls[0][0]).toEqual({
			groups: [{ gid: 'g' }],
			limit: 100
		});
		expect(invoke.mock.calls[1][0]).toEqual({
			groups: [{ gid: 'g', after: 2 }],
			limit: 100
		});
		expect(result.map((m) => m.cursor)).toEqual([1, 2]);
	});

	test('fetchGroupMessagesPages stops paging at maxCursor and drops rows above it', async () => {
		const invoke = vi
			.fn()
			.mockResolvedValueOnce({
				messages: [{ gid: 'g', cursor: 10, at: 10, msg_64: 'a' }],
				next: { groups: [{ gid: 'g', after: 10 }], limit: 100 }
			})
			.mockResolvedValueOnce({
				messages: [
					{ gid: 'g', cursor: 15, at: 15, msg_64: 'b' },
					{ gid: 'g', cursor: 20, at: 20, msg_64: 'c' }
				],
				next: { groups: [{ gid: 'g', after: 20 }], limit: 100 }
			})
			.mockResolvedValueOnce({
				messages: [{ gid: 'g', cursor: 25, at: 25, msg_64: 'd' }]
			});

		const result = await fetchGroupMessagesPages(
			{ FetchManyGroupMessages: invoke },
			{ groups: [{ gid: 'g' }] },
			{ maxCursor: 18 }
		);

		expect(invoke).toHaveBeenCalledTimes(2);
		expect(result.map((m) => m.cursor)).toEqual([10, 15]);
	});
});
