import { describe, it, expect } from 'vitest';
import {
	anikotoEpisodeUrl,
	anikotoHlsSelection,
	classifyMediaType,
	detectMediaSource,
	downloadSourcePage,
	failReasonForSource,
	isInstagramMediaPageUrl,
	isManifestFormatUrl,
	isSeasonFolderName,
	megaPlayOrigin,
	youtubeHeightSelection,
	youtubeProgressiveItag
} from '../src/lib/server/formatSources';

it('validates an exact YouTube height and strips the local marker for extraction', () => {
	const page = 'https://www.youtube.com/shorts/abcdefghijk';
	expect(youtubeHeightSelection(page + '#veloce-height=1920')).toEqual({ url: page, height: 1920 });
	expect(youtubeHeightSelection(page + '#veloce-height=1920%2B140')).toBeUndefined();
	expect(youtubeHeightSelection('https://youtube.com.example/shorts/abcdefghijk#veloce-height=1920')).toBeUndefined();
});

it('accepts only numeric YouTube quality ids from trusted progressive CDN links', () => {
	expect(youtubeProgressiveItag('https://rr1.googlevideo.com/videoplayback?itag=22&sig=abc')).toBe('22');
	expect(youtubeProgressiveItag('https://rr1.googlevideo.com/videoplayback?itag=22%2B140')).toBeNull();
	expect(youtubeProgressiveItag('https://googlevideo.com.example/videoplayback?itag=22')).toBeNull();
});

it('keeps the Anikoto episode separate from the CDN and uses the embed origin for HLS', () => {
	const episode = 'https://anikototv.bz/watch/example/ep-23';
	const playlist = 'https://cdn.example.test/video.m3u8?signature=fixture';
	const embed = 'https://megaplay.buzz/stream/s-2/123/sub?autostart=1';
	expect(anikotoEpisodeUrl(episode + '#player')).toBe(episode);
	expect(anikotoEpisodeUrl('https://anikototv.bz/home')).toBeUndefined();
	expect(megaPlayOrigin(embed)).toBe('https://megaplay.buzz/');
	expect(megaPlayOrigin('https://example.test/stream/s-2/123')).toBeUndefined();
	expect(downloadSourcePage(playlist, embed, episode)).toBe(episode);
	expect(downloadSourcePage(playlist, embed)).toBe('https://anikototv.bz/home');
	expect(downloadSourcePage(playlist, 'https://example.test/watch')).toBe(playlist);
	expect(anikotoHlsSelection(playlist + '#veloce-height=360')).toEqual({ url: playlist, height: 360 });
	expect(anikotoHlsSelection(playlist + '#veloce-height=360%2B720')).toBeUndefined();
	expect(anikotoHlsSelection(playlist.replace('.m3u8', '.mp4') + '#veloce-height=360')).toBeUndefined();
});

it('accepts season labels and rejects traversal or reserved folder names', () => {
	expect(isSeasonFolderName("The Guardian's Story 2nd Season")).toBe(true);
	for (const invalid of ['..', '../Season 2', 'Season 2\\Episode 3', 'NUL', 'COM1.mp4', 'Season 2.', ' Season 2']) {
		expect(isSeasonFolderName(invalid)).toBe(false);
	}
});

describe('detectMediaSource', () => {
	it('detects known platforms', () => {
		expect(detectMediaSource('https://www.youtube.com/watch?v=x')).toBe('youtube');
		expect(detectMediaSource('https://www.instagram.com/reel/AbCd/')).toBe('instagram');
		expect(detectMediaSource('https://www.tiktok.com/@u/video/1')).toBe('tiktok');
	});

	it('falls back to generic', () => {
		expect(detectMediaSource('https://cdn.example.com/v.mp4')).toBe('direct');
		expect(detectMediaSource('https://example.com/youtube.com/watch?v=x')).toBe('generic');
		expect(detectMediaSource('https://drive.google.com/file/d/id/view')).toBe('googledrive');
		expect(detectMediaSource('https://od.lk/player/id')).toBe('opendrive');
		expect(detectMediaSource('https://netfilm.world/spa/videoPlayPage/id')).toBe('omnisave');
	});
});

describe('failReasonForSource', () => {
	it('dispatches MovieBoxHD player pages only on the matching host', () => {
		expect(detectMediaSource('https://movieboxhd.net/play/example?id=1')).toBe('omnisave');
		expect(detectMediaSource('https://movieboxhd.net.example.com/play/example')).toBe('generic');
	});

	it('recognizes Anikoto by hostname and gives episode-specific guidance', () => {
		expect(detectMediaSource('https://anikototv.bz/watch/example/ep-23')).toBe('anikoto');
		expect(detectMediaSource('https://example.com/anikototv.bz/watch/example')).toBe('generic');
		expect(failReasonForSource('anikoto')).toContain('select a server');
	});
	it('returns Instagram-specific guidance for Instagram URLs', () => {
		const msg = failReasonForSource('instagram', 'Instagram sent an empty media response');
		expect(msg.toLowerCase()).toContain('instagram');
		expect(msg.toLowerCase()).not.toContain('youtube');
	});

	it('returns YouTube-specific guidance for YouTube errors', () => {
		const msg = failReasonForSource('youtube', 'This video is not available');
		expect(msg.toLowerCase()).toContain('youtube');
		expect(msg.toLowerCase()).not.toContain('instagram');
	});

	it('reports YouTube DNS failures as network errors', () => {
		const message = failReasonForSource('youtube', 'Temporary failure in name resolution');
		expect(message).toContain('DNS');
	});
});

describe('isManifestFormatUrl', () => {
	it('detects HLS and DASH manifests', () => {
		expect(isManifestFormatUrl('https://cdn.example.com/stream.m3u8?sig=1')).toBe(true);
		expect(isManifestFormatUrl('https://cdn.example.com/manifest.mpd')).toBe(true);
		expect(
			isManifestFormatUrl(
				'https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/1/id/x'
			)
		).toBe(true);
		expect(isManifestFormatUrl('https://googlevideo.com/videoplayback?id=1&itag=22')).toBe(false);
	});
});

describe('isInstagramMediaPageUrl', () => {
	it('accepts post/reel/story paths and rejects homepage', () => {
		expect(isInstagramMediaPageUrl('https://www.instagram.com/reel/AbCd/')).toBe(true);
		expect(isInstagramMediaPageUrl('https://www.instagram.com/p/AbCd/')).toBe(true);
		expect(isInstagramMediaPageUrl('https://www.instagram.com/stories/user/123')).toBe(true);
		expect(isInstagramMediaPageUrl('https://www.instagram.com/')).toBe(false);
		expect(isInstagramMediaPageUrl('https://www.instagram.com/someuser/')).toBe(false);
	});
});

it('routes a declared MIME type before inspecting the filename', () => {
	expect(classifyMediaType('video/mp4; charset=UTF-8')).toEqual({ kind: 'direct', ext: '.mp4' });
	expect(classifyMediaType('application/vnd.apple.mpegurl')).toEqual({ kind: 'manifest', ext: '.mp4' });
	expect(classifyMediaType('text/html')).toBeNull();
});
