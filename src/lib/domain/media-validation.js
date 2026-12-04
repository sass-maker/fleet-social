export const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export const MAX_IMAGE_BYTES = 16_000_000;
// LinkedIn flattens a thread before publishing, so the limit is per post.
export const LINKEDIN_MAX_IMAGES = 4;
// Video posts: single mp4 per post. 95MB keeps uploads under the
// Worker request body limit.
export const MAX_VIDEO_BYTES = 95_000_000;

/** @param {Uint8Array} bytes */
function looksLikeMp4(bytes) {
	return (
		bytes.length >= 12 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70
	);
}

/**
 * Video validation (mp4 only). Sniffs ftyp when bytes are present.
 * @param {{mime: string, size: number, bytes?: Uint8Array}} input
 * @returns {MediaValidationResult}
 */
export function validateVideoUpload(input) {
	const declared = (input.mime || '').toLowerCase().split(';')[0].trim();
	if (declared !== 'video/mp4') {
		return {
			ok: false,
			message: `Unsupported video type: ${input.mime || 'unknown'} (use MP4)`
		};
	}
	if (input.bytes && input.bytes.length > 0 && !looksLikeMp4(input.bytes)) {
		return { ok: false, message: 'File does not look like an MP4 video' };
	}
	if (input.size <= 0) return { ok: false, message: 'Empty file' };
	if (input.size > MAX_VIDEO_BYTES) {
		return { ok: false, message: 'Video too large (max 95MB)' };
	}
	return { ok: true, mime: 'video/mp4' };
}

/** @typedef {{ok: true, mime: string}} MediaValidationOk */
/** @typedef {{ok: false, message: string}} MediaValidationErr */
/** @typedef {MediaValidationOk | MediaValidationErr} MediaValidationResult */

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87 = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89 = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const WEBP_RIFF = [0x52, 0x49, 0x46, 0x46];

/**
 * @param {Uint8Array} bytes
 * @param {number[]} sig
 */
function startsWith(bytes, sig) {
	if (bytes.length < sig.length) return false;
	return sig.every((b, i) => bytes[i] === b);
}

/** @param {Uint8Array} bytes */
export function detectImageMime(bytes) {
	if (startsWith(bytes, PNG)) return 'image/png';
	if (startsWith(bytes, JPEG)) return 'image/jpeg';
	if (startsWith(bytes, GIF87) || startsWith(bytes, GIF89)) return 'image/gif';
	if (
		bytes.length >= 12 &&
		startsWith(bytes, WEBP_RIFF) &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return 'image/webp';
	}
	return null;
}

/**
 * @param {{mime: string, size: number, maxBytes?: number, bytes?: Uint8Array}} input
 * @returns {MediaValidationResult}
 */
export function validateImageUpload(input) {
	const declared = (input.mime || '').toLowerCase().split(';')[0].trim();
	let mime = declared;

	if (input.bytes && input.bytes.length > 0) {
		const sniffed = detectImageMime(input.bytes);
		if (!sniffed) {
			return {
				ok: false,
				message: `Unsupported media type: ${input.mime || 'unknown'} (use PNG, JPEG, WebP, or GIF)`
			};
		}
		mime = sniffed;
	}

	if (!ALLOWED_IMAGE_MIMES.has(mime)) {
		return {
			ok: false,
			message: `Unsupported media type: ${input.mime || 'unknown'} (use PNG, JPEG, WebP, or GIF)`
		};
	}

	const max = input.maxBytes ?? MAX_IMAGE_BYTES;
	if (input.size <= 0) return { ok: false, message: 'Empty file' };
	if (input.size > max) {
		const mb = Math.round(max / 1_000_000);
		return { ok: false, message: `File too large (max ${mb}MB)` };
	}
	return { ok: true, mime };
}
