export const THREAD_DELIMITER = '\n---\n';

/** @param {string} body */
export function splitThreadSegments(body) {
	if (body == null || body === '') return [''];
	// Pasted Windows text uses \r\n, so normalize before looking for the delimiter.
	return body.replace(/\r\n/g, '\n').split(THREAD_DELIMITER);
}

/** @param {Array<string | null | undefined>} texts */
export function joinThreadTexts(texts) {
	return texts
		.map((text) => (text ?? '').trim())
		.filter(Boolean)
		.join('\n\n');
}

/** @param {string} body */
export function flattenThreadBody(body) {
	return joinThreadTexts(splitThreadSegments(body));
}
