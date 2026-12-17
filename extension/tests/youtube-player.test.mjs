import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const utilities = readFileSync(new URL('../static/media-utils.js', import.meta.url), 'utf8');
const watch = new URL('https://www.youtube.com/watch?v=Abcdef12345');
const stream = 'https://r1.googlevideo.com/videoplayback?sig=a%2Bb&si=z&x=2&x=1';
const quality = (itag, height, extra = {}) => ({
	itag, height, url: stream, audioQuality: 'AUDIO_QUALITY_MEDIUM', mimeType: 'video/mp4; codecs="avc1, mp4a"', ...extra
});
const response = (id, formats) => ({
	videoDetails: { videoId: id }, playabilityStatus: { status: 'OK' }, streamingData: { formats }
});

function getFormats({ url = watch, initial, player } = {}) {
	const env = { URL, URLSearchParams, location: url, document: { querySelector: () => player }, ytInitialPlayerResponse: initial };
	runInNewContext(utilities, env);
	return JSON.parse(JSON.stringify(env.__veloceMedia.readYouTubePlayerFormats('Abcdef12345')));
}

test('lists the active player’s muxed qualities in descending order and preserves signed URLs', () => {
	const initial = response('Abcdef12345', [quality(18, 360)]);
	const player = {
		querySelector: () => null,
		getPlayerResponse: () => response('Abcdef12345', [
			quality(18, 360, { url: stream + '&itag=18' }),
			quality(22, 720, { url: stream + '&itag=22' })
		])
	};
	const rows = getFormats({ initial, player });
	assert.deepEqual(rows.map(({ label }) => label), ['720p MP4', '360p MP4']);
	assert.equal(rows[0].url, stream + '&itag=22');
	assert.equal(rows[0].kind, 'progressive');
});

test('reads the initial response on Shorts and ignores stale responses after navigation', () => {
	const initial = response('Abcdef12345', [quality(18, 360)]);
	const shorts = new URL('https://www.youtube.com/shorts/Abcdef12345');
	assert.equal(getFormats({ url: shorts, initial }).length, 1);
	assert.deepEqual(getFormats({ url: new URL('https://www.youtube.com/watch?v=Abcdef12346'), initial }), []);
	assert.deepEqual(getFormats({ initial: response('Abcdef12346', initial.streamingData.formats) }), []);
});

test('shows a higher split quality when its video and audio are both available', () => {
	const initial = response('Abcdef12345', [quality(18, 360)]);
	const video = quality(137, 1080, { audioQuality: undefined, mimeType: 'video/mp4; codecs="avc1"', contentLength: '4096' });
	const audio = { itag: 140, url: stream + '&itag=140', mimeType: 'audio/mp4; codecs="mp4a"', contentLength: '1024' };
	initial.streamingData.adaptiveFormats = [video, audio];
	const rows = getFormats({ initial });
	assert.deepEqual(rows.map(({ label }) => label), ['1080p MP4', '360p MP4']);
	assert.equal(rows[0].kind, 'adaptive');
	assert.equal(rows[0].url, watch.href + '#veloce-height=1080');
	assert.equal(rows[0].filesize, 5120);
	initial.streamingData.adaptiveFormats = [video, { ...audio, drmTrackType: 'encrypted' }];
	assert.deepEqual(getFormats({ initial }).map(({ label }) => label), ['360p MP4']);
});

test('excludes encrypted, silent, cipher-only, expired and untrusted streams', () => {
	const entries = [
		quality(18, 360, { drmFamilies: ['WIDEVINE'] }),
		quality(22, 720, { audioQuality: undefined }),
		quality(37, 1080, { url: undefined, signatureCipher: 's=opaque' }),
		quality(38, 3072, { url: stream + '&expire=1' }),
		quality(59, 480, { url: 'https://googlevideo.com.example/videoplayback' })
	];
	assert.deepEqual(getFormats({ initial: response('Abcdef12345', entries) }), []);
	const initial = response('Abcdef12345', [quality(18, 360)]);
	assert.deepEqual(getFormats({ initial, player: { querySelector: () => ({ mediaKeys: {} }) } }), []);
});
