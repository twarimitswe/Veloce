import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import path from 'path';
import { findCompletedTrackFile, isPreparedTrackFresh, parseFailedIndices, playlistFilesByStem, prepareResumePosition, repairPlaylistPosition, trackStem } from '../src/lib/server/playlistTrack';

describe('playlistTrack', () => {
	const tmp = path.join(process.cwd(), 'tests', '_tmp_playlist_track');

	beforeEach(() => {
		rmSync(tmp, { recursive: true, force: true });
		mkdirSync(tmp, { recursive: true });
	});

	afterEach(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	it('builds track stem with index prefix', () => {
		expect(trackStem({ url: 'https://x', title: 'Song', index: 3 }, 2)).toBe('03 - Song');
	});

	it('finds the finished media file for the exact track stem', () => {
		const stem = '01 - Hello';
		writeFileSync(path.join(tmp, '01 - Hello.m4a'), Buffer.from([0, 0, 0, 12, 102, 116, 121, 112, 77, 52, 65, 32]));
		writeFileSync(path.join(tmp, '01 - Hello.m4a.veloce_done'), '');
		expect(findCompletedTrackFile(tmp, stem)).toContain('01 - Hello.m4a');
	});

	it('rewinds past a falsely completed manifest and requeues a failed placeholder', () => {
		const entries = [
			{ url: 'https://x/a', title: 'Audio' },
			{ url: 'https://x/b', title: 'Stream' },
			{ url: 'https://x/c', title: 'Empty' }
		];
		writeFileSync(path.join(tmp, '01 - Audio.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]));
		writeFileSync(path.join(tmp, '02 - Stream.m3u8'), '#EXTM3U\n');
		writeFileSync(path.join(tmp, '03 - Empty.m4a'), Buffer.alloc(4096));
		expect(repairPlaylistPosition(entries, tmp, 3, [2])).toEqual({
			index: 1, completed: 1, failedIndices: []
		});
		expect(findCompletedTrackFile(tmp, '02 - Stream')).toBeNull();
		expect(findCompletedTrackFile(tmp, '03 - Empty')).toBeNull();
	});

	it('reuses an index across resume checks while revalidating files on disk', () => {
		const entries = [
			{ url: 'https://x/a', title: 'First' },
			{ url: 'https://x/b', title: 'Second' }
		];
		const first = path.join(tmp, '01 - First.webm');
		const second = path.join(tmp, '02 - Second.webm');
		const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
		writeFileSync(first, webm);
		writeFileSync(second, webm);
		const files = playlistFilesByStem(tmp);
		rmSync(second);
		expect(repairPlaylistPosition(entries, 'unused', 2, [], files)).toEqual({
			index: 1, completed: 1, failedIndices: []
		});
		expect(prepareResumePosition(entries, 'unused', 0, 0, [], files)).toEqual({
			index: 1, completed: 1, failedIndices: []
		});
	});

	it('ignores in-progress downloads with veloce_state', () => {
		const stem = '02 - Partial';
		writeFileSync(path.join(tmp, '02 - Partial.webm'), 'partial');
		writeFileSync(path.join(tmp, '02 - Partial.webm.veloce_state'), '{}');
		expect(findCompletedTrackFile(tmp, stem)).toBeNull();
	});

	it('parses failed index list', () => {
		expect(parseFailedIndices([0, 5, 'x', 1.5])).toEqual([0, 5]);
		expect(parseFailedIndices(null)).toEqual([]);
	});

	it('keeps a ready Google CDN URL through a slow previous track when its signature still has time', () => {
		const nowMs = 1_800_000_000_000;
		const google = (seconds: number) => `https://rr1.googlevideo.com/videoplayback?expire=${nowMs / 1000 + seconds}`;
		expect(isPreparedTrackFresh(google(3600), 135_000, nowMs)).toBe(true);
		expect(isPreparedTrackFresh(google(20), 1000, nowMs)).toBe(false);
		expect(isPreparedTrackFresh(google(3600), 601_000, nowMs)).toBe(false);
		expect(isPreparedTrackFresh('https://example.com/media.m4a', 135_000, nowMs)).toBe(false);
	});
});
