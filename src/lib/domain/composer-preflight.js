import { LINKEDIN_MAX_IMAGES, MAX_VIDEO_BYTES } from './media-validation.js';
import { validatePollConfig } from './poll.js';
import { flattenThreadBody, splitThreadSegments } from './thread-text.js';
import {
	PLATFORM_LIMITS,
	countGraphemes,
	mastodonWeightedLength,
	validateBlueskyText
} from './validation/text.js';

/** @typedef {{ mime?: string | null, segmentIndex?: number | null, sizeBytes?: number }} Attachment */
/** @typedef {keyof typeof PLATFORM_LIMITS | 'instagram'} LimitedPlatform */

export const THREADS_MAX_LINKS = 5;
const INSTAGRAM_CAPTION_MAX = 2_200;

/** @param {string} body */
export function countThreadsLinks(body) {
	const matches = body.match(/https?:\/\/[^\s]+/gi) ?? [];
	return new Set(matches.map((url) => url.replace(/[.,);:!?]+$/, '').toLowerCase()).filter(Boolean))
		.size;
}

/** @param {ReadonlyArray<Attachment>} media */
export function checkLinkedInMedia(media) {
	if (media.length > LINKEDIN_MAX_IMAGES) {
		return `LinkedIn combines the thread into one post — max ${LINKEDIN_MAX_IMAGES} images (${media.length} attached)`;
	}
	const videos = media.filter(({ mime }) => (mime || '').toLowerCase().startsWith('video/'));
	if (videos.length > 1) return 'LinkedIn allows one video per post';
	if (videos.length && videos.length < media.length)
		return 'LinkedIn video posts cannot include images';
	return null;
}

/** @param {string} title @param {string} body @param {ReadonlyArray<Attachment>} media */
export function checkYouTubeDraft(title, body, media) {
	const trimmedTitle = title.trim();
	if (!trimmedTitle || trimmedTitle.length > 100)
		return 'YouTube needs a title of 1–100 characters';
	if (body.length > PLATFORM_LIMITS.youtube)
		return 'YouTube description is too long (max 5,000 characters)';
	if (media.length !== 1 || media[0]?.mime !== 'video/mp4' || (media[0]?.segmentIndex ?? 0) !== 0)
		return 'YouTube needs exactly one MP4 video';
	return null;
}

/**
 * @param {string} body
 * @param {ReadonlyArray<Attachment>} media
 */
function checkInstagramReel(body, media) {
	// The published Reel uses one caption, even when the original draft has multiple segments.
	const length = flattenThreadBody(body).length;
	const issues = [];
	if (length > INSTAGRAM_CAPTION_MAX) {
		issues.push('Instagram caption is too long (max 2,200 characters)');
	}
	const video = media[0];
	if (media.length === 1 && video?.mime === 'video/mp4' && video.sizeBytes === undefined) {
		issues.push('Provide the MP4 byte size to check the Instagram Reels limit');
	} else if (
		media.length !== 1 ||
		video?.mime !== 'video/mp4' ||
		!video.sizeBytes ||
		video.sizeBytes < 0 ||
		video.sizeBytes > MAX_VIDEO_BYTES
	) {
		issues.push('Instagram Reels require exactly one MP4 video up to 95 MB');
	}
	return {
		platform: 'instagram',
		ok: issues.length === 0,
		lengths: [length],
		max: INSTAGRAM_CAPTION_MAX,
		issues
	};
}

/**
 * @param {{
 *   body: string,
 *   platforms: LimitedPlatform[],
 *   overrides?: Partial<Record<LimitedPlatform, string | null>>,
 *   media?: Attachment[],
 *   youtubeTitle?: string,
 *   mastodonMaxCharacters?: number,
 *   mastodonPoll?: unknown
 * }} input
 */
export function preflightComposerDraft(input) {
	const media = input.media ?? [];
	const checks = input.platforms.map((platform) => {
		const body = input.overrides?.[platform] ?? input.body;
		if (platform === 'instagram') return checkInstagramReel(body, media);
		const segments =
			platform === 'linkedin' || platform === 'youtube'
				? [flattenThreadBody(body)]
				: splitThreadSegments(body);
		const max =
			platform === 'mastodon'
				? (input.mastodonMaxCharacters ?? PLATFORM_LIMITS.mastodon)
				: PLATFORM_LIMITS[platform];
		const issues = [];
		const lengths = segments.map((text, index) => {
			if (platform === 'bluesky') {
				const check = validateBlueskyText(text, max);
				if (!check.ok) issues.push(`Post ${index + 1}: ${check.message}`);
				return check.length;
			}
			const length = platform === 'mastodon' ? mastodonWeightedLength(text) : countGraphemes(text);
			if (length > max) issues.push(`Post ${index + 1} has ${length} characters (max ${max})`);
			return length;
		});
		if (platform === 'threads') {
			const count = countThreadsLinks(body);
			if (count > THREADS_MAX_LINKS)
				issues.push(`Threads allows max ${THREADS_MAX_LINKS} links per post (${count} found)`);
		}
		if (platform === 'linkedin') {
			const issue = checkLinkedInMedia(media);
			if (issue) issues.push(issue);
		}
		if (platform === 'youtube') {
			const issue = checkYouTubeDraft(input.youtubeTitle ?? '', body, media);
			if (issue) issues.push(issue);
		}
		if (platform === 'mastodon' && input.mastodonPoll != null) {
			const poll = validatePollConfig(input.mastodonPoll);
			if (!poll.ok) issues.push(poll.error);
		}
		return { platform, ok: issues.length === 0, lengths, max, issues };
	});
	return { ok: checks.every(({ ok }) => ok), checks };
}
