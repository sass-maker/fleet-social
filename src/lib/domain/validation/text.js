const utf8Encoder = new TextEncoder();

export const PLATFORM_LIMITS = /** @type {const} */ ({
	bluesky: 300,
	mastodon: 500,
	linkedin: 3000,
	threads: 500,
	youtube: 5000,
	x: 280
});

/** @typedef {{ok: boolean, length: number, max: number, message?: string}} TextValidation */

/** @param {string} text */
export function countGraphemes(text) {
	if (!text) return 0;
	try {
		const Seg = Intl.Segmenter;
		if (Seg) {
			const seg = new Seg(undefined, { granularity: 'grapheme' });
			return [...seg.segment(text)].length;
		}
	} catch {
		/* fall through */
	}
	return [...text].length;
}

/**
 * @param {string} text
 * @param {{urlLength?: number}} options
 */
export function mastodonWeightedLength(text, options = {}) {
	const urlLength = options.urlLength ?? 23;
	if (!text) return 0;
	const re = /https?:\/\/[^\s]+/gi;
	let weighted = 0;
	let lastIndex = 0;
	let match;
	while ((match = re.exec(text)) !== null) {
		weighted += countGraphemes(text.slice(lastIndex, match.index));
		weighted += urlLength;
		lastIndex = match.index + match[0].length;
	}
	weighted += countGraphemes(text.slice(lastIndex));
	return weighted;
}

/**
 * @param {number} length
 * @param {number} max
 * @param {string} label
 */
function tooLong(length, max, label) {
	return {
		ok: false,
		length,
		max,
		message: `${length} / ${max} characters (${label})`
	};
}

/**
 * @param {string} text
 * @param {number} [maxGraphemes]
 * @returns {TextValidation}
 */
export function validateBlueskyText(text, maxGraphemes = PLATFORM_LIMITS.bluesky) {
	const length = countGraphemes(text);
	if (length > maxGraphemes) {
		return {
			ok: false,
			length,
			max: maxGraphemes,
			message: `${length} graphemes — over by ${length - maxGraphemes} (max ${maxGraphemes})`
		};
	}
	const bytes = utf8Encoder.encode(text).length;
	if (bytes > 3000) {
		return {
			ok: false,
			length,
			max: maxGraphemes,
			message: `Text exceeds 3000 UTF-8 bytes (${bytes})`
		};
	}
	return { ok: true, length, max: maxGraphemes };
}

/**
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {TextValidation}
 */
export function validateMastodonText(text, maxChars = PLATFORM_LIMITS.mastodon) {
	const length = mastodonWeightedLength(text);
	if (length > maxChars) {
		return {
			ok: false,
			length,
			max: maxChars,
			message: `${length} / ${maxChars} characters on this instance`
		};
	}
	return { ok: true, length, max: maxChars };
}

export const LINKEDIN_MAX_CHARS = PLATFORM_LIMITS.linkedin;
export const THREADS_MAX_CHARS = PLATFORM_LIMITS.threads;
export const X_MAX_CHARS = PLATFORM_LIMITS.x;

/**
 * @param {string} text
 * @returns {TextValidation}
 */
export function validateLinkedinText(text, maxChars = LINKEDIN_MAX_CHARS) {
	const length = countGraphemes(text);
	if (length > maxChars) return tooLong(length, maxChars, 'LinkedIn max 3000');
	return { ok: true, length, max: maxChars };
}

/**
 * @param {string} text
 * @returns {TextValidation}
 */
export function validateThreadsText(text, maxChars = THREADS_MAX_CHARS) {
	const length = countGraphemes(text);
	if (length > maxChars) return tooLong(length, maxChars, 'Threads max 500');
	return { ok: true, length, max: maxChars };
}

/**
 * @param {string} text
 * @returns {TextValidation}
 */
export function validateXText(text, maxChars = X_MAX_CHARS) {
	const length = countGraphemes(text);
	if (length > maxChars) return tooLong(length, maxChars, 'X max 280');
	return { ok: true, length, max: maxChars };
}

/** @param {string} text */
export function validateCopyAcrossPlatforms(text, mastodonMaxCharacters = 500) {
	return {
		graphemes: countGraphemes(text),
		mastodonLength: mastodonWeightedLength(text),
		bluesky: validateBlueskyText(text),
		mastodon: validateMastodonText(text, mastodonMaxCharacters),
		linkedin: validateLinkedinText(text),
		threads: validateThreadsText(text),
		x: validateXText(text)
	};
}
