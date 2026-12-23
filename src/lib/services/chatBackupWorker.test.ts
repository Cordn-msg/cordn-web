import { afterEach, describe, expect, test, vi } from 'vitest';

interface WorkerScope {
	onmessage?: (event: MessageEvent) => Promise<void>;
	postMessage?: (message: WorkerReply) => void;
}

interface WorkerReply {
	ok: boolean;
	iv?: string;
	ciphertext?: string;
	plaintext?: string;
	message?: string;
}

const worker = vi.hoisted(() => ({
	scope: null as null | {
		onmessage?: (event: MessageEvent) => Promise<void>;
	},
	replies: [] as WorkerReply[],
	waiters: [] as Array<(value: WorkerReply) => void>
}));

async function loadWorker() {
	const scope: WorkerScope = {
		postMessage: (message: WorkerReply) => {
			worker.replies.push(message);
			worker.waiters.shift()?.(message);
		}
	};
	worker.scope = scope;
	vi.stubGlobal('self', scope);
	vi.resetModules();
	await import('./chatBackupWorker');
	if (!scope.onmessage) throw new Error('worker onmessage not installed');
	return scope.onmessage;
}

function send(req: unknown): Promise<WorkerReply> {
	return new Promise((resolve) => {
		worker.waiters.push(resolve);
		void worker.scope?.onmessage?.({ data: req } as MessageEvent);
	});
}

describe('backup worker raw-key ops (signer-locked en backups)', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		worker.waiters.length = 0;
		worker.replies.length = 0;
	});

	test('encrypt-with-key and decrypt-with-key round-trip the document', async () => {
		await loadWorker();
		const keyHex = '11'.repeat(32);
		const encrypted = await send({
			op: 'encrypt-with-key',
			keyHex,
			plaintext: '{"manifest":{"magic":"cordn-web-backup"},"note":"ünïcödé"}'
		});
		expect(encrypted.ok).toBe(true);
		expect(encrypted.iv).toEqual(expect.any(String));
		expect(encrypted.ciphertext).toEqual(expect.any(String));

		const decrypted = await send({
			op: 'decrypt-with-key',
			keyHex,
			iv: encrypted.iv,
			ciphertext: encrypted.ciphertext
		});
		expect(decrypted).toEqual({
			ok: true,
			plaintext: '{"manifest":{"magic":"cordn-web-backup"},"note":"ünïcödé"}'
		});

		const wrong = await send({
			op: 'decrypt-with-key',
			keyHex: '22'.repeat(32),
			iv: encrypted.iv,
			ciphertext: encrypted.ciphertext
		});
		expect(wrong.ok).toBe(false);
	});

	test('rejects a bad key length without encrypting', async () => {
		await loadWorker();
		const reply = await send({ op: 'encrypt-with-key', keyHex: 'abcd', plaintext: 'x' });
		expect(reply.ok).toBe(false);
	});
});
