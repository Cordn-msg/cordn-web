import { isHeicMime, mediaExtFromMime, replaceFileExt } from './mediaSniff';
import { isNativePlatform, nativeImageToJpeg } from './nativeShims';

/**
 * Strips EXIF/metadata from an image file before it is staged (and later
 * encrypted + uploaded): decoding to pixels and re-encoding produces a fresh
 * file with no capture location, device model, or timestamps, and orientation
 * baked into the pixels. For a privacy-first messenger the encrypted blob
 * should carry pixels, not identity — it outlives group membership on
 * content-addressed stores (spec §8: prior disclosure).
 *
 * Runs at staging, so the composer preview shows the exact bytes that will be
 * encrypted — WYSIWYG privacy. Sender-side by necessity: the spec binds
 * mime/filename/x to the exact plaintext, so nothing can change after send.
 *
 * - HEIC/HEIF on native: the WebView cannot decode HEIC (no HEVC image support
 *   in Chromium), so the SanitizeImage Java plugin transcodes with the platform
 *   decoder (API 28+). On web, Safari's canvas can decode HEIC natively and the
 *   same re-encode applies; Chromium falls through to the original file.
 * - Everything else: createImageBitmap + canvas re-encode (PNG stays PNG —
 *   lossless and alpha-safe; JPEG/WebP at q0.9). GIF is skipped: canvas keeps
 *   only the first frame of an animation. Animated WebP is skipped for the
 *   same reason (its ANIM/VP8X header is checked before decoding).
 * - Decoding is capped at {@link MAX_IMAGE_DECODE_PIXELS}: a huge picture is
 *   decoded scaled down (JPEG/WebP scale inside the decoder) instead of asking
 *   the device for a full-size bitmap that can OOM the WebView. A format that
 *   cannot scale on decode and exceeds the cap is left as-is rather than risking
 *   a crash.
 * - Any failure returns the original file unchanged (labels stay truthful —
 *   mediaResultToFile sniffed them): a sendable image beats a blocked send.
 */

// ponytail: runs on the main thread — decode is browser-threaded internally and
// toBlob encodes async, so the one-shot staging flow doesn't jank. If big
// photo batches ever visibly stutter, lift this into a one-shot worker the way
// runMediaWorker does it (the File→File seam makes that a mechanical move).
const SKIP_SANITIZE = new Set(['image/gif', 'image/svg+xml']);

const KEEP_TYPE = new Set(['image/png', 'image/webp']);

/** Largest bitmap we are willing to allocate (~16 MP, a phone camera photo is ~12). */
export const MAX_IMAGE_DECODE_PIXELS = 16_000_000;

export interface ImageHeaderInfo {
	width?: number;
	height?: number;
	animated?: boolean;
}

/**
 * Minimal header sniff (no full decode) for the formats sanitizeImageFile sees:
 * dimensions for the decode cap, and the animated-WebP bit so an animation is
 * left intact instead of flattened to its first frame.
 */
export function parseImageHeader(bytes: Uint8Array): ImageHeaderInfo {
	// PNG: 8-byte signature, IHDR length+type, then width/height big-endian.
	if (
		bytes.length >= 24 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		return { width: view.getUint32(16), height: view.getUint32(20) };
	}
	// WebP: RIFF....WEBP, then a VP8X/VP8/VP8L chunk.
	if (
		bytes.length >= 30 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
		if (chunk === 'VP8X') {
			const animated = (bytes[20] & 0x02) !== 0;
			const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
			const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
			return { width, height, animated };
		}
		if (chunk === 'VP8 ') {
			const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
			const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
			return { width, height, animated: false };
		}
		if (chunk === 'VP8L') {
			const b = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
			const width = (b & 0x3fff) + 1;
			const height = ((b >> 14) & 0x3fff) + 1;
			return { width, height, animated: false };
		}
	}
	// JPEG: walk segments to SOF0..SOF3/SOF5..SOF7/SOF9..SOF11.
	if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		let offset = 2;
		while (offset + 9 <= bytes.length) {
			if (bytes[offset] !== 0xff) {
				offset += 1;
				continue;
			}
			const marker = bytes[offset + 1];
			if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
				offset += 2;
				continue;
			}
			if (marker === 0xd9 || marker === 0xda) break;
			const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb);
			if (isSof) {
				const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
				const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
				return { width, height };
			}
			offset += 2 + Math.max(2, length);
		}
	}
	return {};
}

async function readImageHeaderInfo(file: File): Promise<ImageHeaderInfo> {
	// JPEG EXIF segments can be large; 256 KiB is enough to reach SOF in practice.
	const bytes = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
	return parseImageHeader(bytes);
}

export async function sanitizeImageFile(file: File): Promise<File> {
	const mime = file.type;
	if (!mime.startsWith('image/') || SKIP_SANITIZE.has(mime)) return file;

	if (isHeicMime(mime) && isNativePlatform()) {
		return (await nativeImageToJpeg(file)) ?? file;
	}

	try {
		const info = await readImageHeaderInfo(file);
		// Keep animations whole: re-encoding a single frame loses the motion.
		if (info.animated) return file;

		const pixels = info.width && info.height ? info.width * info.height : 0;
		let bitmap: ImageBitmap;
		if (pixels > MAX_IMAGE_DECODE_PIXELS) {
			// JPEG/WebP can decode scaled; anything else would still allocate the
			// full bitmap, so leave it alone instead of risking an OOM crash.
			const scalable = mime === 'image/jpeg' || mime === 'image/webp';
			if (!scalable || !info.width || !info.height) return file;
			const scale = Math.sqrt(MAX_IMAGE_DECODE_PIXELS / pixels);
			const resizeWidth = Math.max(1, Math.floor(info.width * scale));
			const resizeHeight = Math.max(1, Math.floor(info.height * scale));
			bitmap = await createImageBitmap(file, {
				resizeWidth,
				resizeHeight,
				resizeQuality: 'high'
			});
		} else {
			bitmap = await createImageBitmap(file);
		}
		const canvas = document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
		bitmap.close();
		const type = KEEP_TYPE.has(mime) ? mime : 'image/jpeg';
		const blob = await new Promise<Blob | null>((resolve) =>
			canvas.toBlob(resolve, type, type === 'image/jpeg' ? 0.9 : undefined)
		);
		if (!blob) return file;
		return new File([blob], replaceFileExt(file.name, mediaExtFromMime(type)), { type });
	} catch {
		return file;
	}
}
