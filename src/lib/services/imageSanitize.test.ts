import { describe, expect, test } from 'vitest';
import { MAX_IMAGE_DECODE_PIXELS, parseImageHeader } from './imageSanitize';

function png(width: number, height: number): Uint8Array {
	const bytes = new Uint8Array(24);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const view = new DataView(bytes.buffer);
	view.setUint32(16, width);
	view.setUint32(20, height);
	return bytes;
}

function webpVp8x(width: number, height: number, animated: boolean): Uint8Array {
	const bytes = new Uint8Array(32);
	bytes.set([0x52, 0x49, 0x46, 0x46], 0);
	bytes.set([0x57, 0x45, 0x42, 0x50], 8);
	bytes.set([0x56, 0x50, 0x38, 0x58], 12);
	bytes[20] = animated ? 0x02 : 0x00;
	const w = width - 1;
	const h = height - 1;
	bytes[24] = w & 0xff;
	bytes[25] = (w >> 8) & 0xff;
	bytes[26] = (w >> 16) & 0xff;
	bytes[27] = h & 0xff;
	bytes[28] = (h >> 8) & 0xff;
	bytes[29] = (h >> 16) & 0xff;
	return bytes;
}

function jpeg(width: number, height: number): Uint8Array {
	const bytes = new Uint8Array(20);
	bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00], 0);
	bytes.set([0xff, 0xc0, 0x00, 0x11, 0x08], 10);
	bytes[15] = height >> 8;
	bytes[16] = height & 0xff;
	bytes[17] = width >> 8;
	bytes[18] = width & 0xff;
	return bytes;
}

describe('parseImageHeader', () => {
	test('reads PNG dimensions', () => {
		expect(parseImageHeader(png(800, 600))).toEqual({ width: 800, height: 600 });
	});

	test('reads WebP dimensions and animation flag', () => {
		expect(parseImageHeader(webpVp8x(64, 48, false))).toEqual({
			width: 64,
			height: 48,
			animated: false
		});
		expect(parseImageHeader(webpVp8x(64, 48, true)).animated).toBe(true);
	});

	test('walks JPEG segments to SOF', () => {
		expect(parseImageHeader(jpeg(4032, 3024))).toEqual({ width: 4032, height: 3024 });
	});

	test('returns empty info for unreadable bytes', () => {
		expect(parseImageHeader(new Uint8Array([1, 2, 3]))).toEqual({});
	});

	test('cap is 16 megapixels', () => {
		expect(MAX_IMAGE_DECODE_PIXELS).toBe(16_000_000);
	});
});
