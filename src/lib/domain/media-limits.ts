export {
	ALLOWED_IMAGE_MIMES,
	MAX_IMAGE_BYTES,
	MAX_VIDEO_BYTES,
	detectImageMime,
	validateImageUpload,
	validateVideoUpload
} from './media-validation.js';
export type {
	MediaValidationOk,
	MediaValidationErr,
	MediaValidationResult
} from './media-validation.js';

export const BLUESKY_MAX_IMAGE_BYTES = 1_000_000;
export const LINKEDIN_MAX_IMAGE_BYTES = 8_000_000;
// LinkedIn combines a flattened thread into one post, so this is a per-post
// cap. The provider imports this, so the two cannot drift.
export const LINKEDIN_MAX_IMAGES = 4;
export const X_MAX_IMAGE_BYTES = 5_000_000;
export const X_MAX_GIF_BYTES = 15_000_000;
export const MAX_IMAGES_PER_SEGMENT = 4;

export function canAttachMoreImages(currentCount: number, max = MAX_IMAGES_PER_SEGMENT): boolean {
	return currentCount < max;
}

export function remapSegmentIndexAfterRemoval(
	segmentIndex: number,
	removedIndex: number
): number | null {
	if (segmentIndex === removedIndex) return null;
	if (segmentIndex > removedIndex) return segmentIndex - 1;
	return segmentIndex;
}

export function groupMediaBySegment<T extends { segmentIndex?: number | null }>(
	items: T[]
): Map<number, T[]> {
	const map = new Map<number, T[]>();
	for (const item of items) {
		const idx = item.segmentIndex ?? 0;
		const list = map.get(idx) ?? [];
		list.push(item);
		map.set(idx, list);
	}
	return map;
}
