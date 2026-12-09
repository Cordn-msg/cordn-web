import { describe, expect, it } from 'vitest';
import { dedupeKeyPackageRows } from './keyPackageSearch';

describe('key-package row dedupe', () => {
	it('keeps one row per package even when several coordinators serve it', () => {
		const rows = [
			{ kp_ref: 'shared', coordinatorKey: 'aa' },
			{ kp_ref: 'shared', coordinatorKey: 'bb' },
			{ kp_ref: 'other', coordinatorKey: 'bb' }
		];

		expect(dedupeKeyPackageRows(rows)).toEqual([
			{ kp_ref: 'shared', coordinatorKey: 'aa' },
			{ kp_ref: 'other', coordinatorKey: 'bb' }
		]);
	});
});
