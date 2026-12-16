import path from 'path';
import { closeSync, openSync, readdirSync, readSync, statSync } from 'fs';
import type { PlaylistEntry } from './extractor';
import { sanitizeFileName } from './util';
import { hasResumeState, isMarkedComplete } from './resumePaths';

export function trackStem(entry: PlaylistEntry, index: number): string {
	const num = String(entry.index ?? index + 1).padStart(2, '0');
	const trackTitle = entry.title || `Track ${index + 1}`;
	return sanitizeFileName(`${num} - ${trackTitle}`);
}

export function isTrackCompleteOnDisk(filePath: string): boolean {
	if (hasResumeState(filePath) && !isMarkedComplete(filePath)) return false;
	const ext = path.extname(filePath).toLowerCase();
	if (!['.m4a', '.mp4', '.m4v', '.webm', '.mkv', '.mp3', '.aac', '.ogg', '.opus', '.flac', '.wav', '.mov', '.ts'].includes(ext)) return false;
	try {
		if (!statSync(filePath).isFile()) return false;
		const fd = openSync(filePath, 'r');
		const head = Buffer.alloc(192);
		try {
			if (readSync(fd, head, 0, head.length, 0) < 8) return false;
		} finally {
			closeSync(fd);
		}
		const text = head.toString('ascii');
		switch (ext) {
			case '.m4a': case '.mp4': case '.m4v': case '.mov':
				return ['ftyp', 'moov', 'mdat', 'wide'].includes(text.slice(4, 8));
			case '.webm': case '.mkv': return head.readUInt32BE(0) === 0x1a45dfa3;
			case '.ogg': case '.opus': return text.startsWith('OggS');
			case '.flac': return text.startsWith('fLaC') || text.startsWith('ID3');
			case '.wav': return text.startsWith('RIFF') && text.slice(8, 12) === 'WAVE';
			case '.ts': return head[0] === 0x47 && head[188] === 0x47;
			default: return text.startsWith('ID3') || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
		}
	} catch {
		return false;
	}
}

export function playlistFilesByStem(saveDir: string): Map<string, string[]> {
	const files = new Map<string, string[]>();
	try {
		for (const file of readdirSync(saveDir, { withFileTypes: true })) {
			if (!file.isFile() || /\.(?:veloce_done|veloce_state|part|ytdl)$/.test(file.name)) continue;
			const stem = path.parse(file.name).name;
			const existing = files.get(stem) ?? [];
			existing.push(path.join(saveDir, file.name));
			files.set(stem, existing);
		}
	} catch { /* no recorded tracks on disk */ }
	return files;
}

export function findCompletedTrackFile(saveDir: string, stem: string): string | null {
	return playlistFilesByStem(saveDir).get(stem)?.find(isTrackCompleteOnDisk) ?? null;
}

/** Revisit older jobs that counted manifests or failed placeholders as tracks. */
export function repairPlaylistPosition(entries: PlaylistEntry[], saveDir: string, index: number, failedIndices: number[], files = playlistFilesByStem(saveDir)) {
	let completed = 0;
	for (let i = 0; i < Math.min(index, entries.length); i++) {
		const candidates = files.get(trackStem(entries[i], i)) ?? [];
		if (candidates.some(isTrackCompleteOnDisk)) {
			completed++;
			continue;
		}
		if (!failedIndices.includes(i) || candidates.length) {
			const failed = failedIndices.filter((j) => {
				const oldFiles = entries[j] && files.get(trackStem(entries[j], j));
				return j < i || !oldFiles?.length;
			});
			return { index: i, completed, failedIndices: failed };
		}
	}
	return { index, completed, failedIndices };
}

export function prepareResumePosition(
	entries: PlaylistEntry[],
	saveDir: string,
	index: number,
	completed: number,
	failedIndices: number[],
	files = playlistFilesByStem(saveDir)
): { index: number; completed: number; failedIndices: number[] } {
	let i = index;
	let done = completed;
	const failed = [...failedIndices];
	while (i < entries.length) {
		if (failed.includes(i)) {
			i++;
			continue;
		}
		if (files.get(trackStem(entries[i], i))?.some(isTrackCompleteOnDisk)) {
			done++;
			i++;
			continue;
		}
		break;
	}
	return { index: i, completed: done, failedIndices: failed };
}

export function parseFailedIndices(raw: unknown): number[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0);
}

export function isPreparedTrackFresh(url: string, ageMs: number, nowMs = Date.now()): boolean {
	const source = new URL(url);
	if (source.hostname.endsWith('.googlevideo.com') || source.hostname === 'googlevideo.com') {
		const expireSeconds = Number(source.searchParams.get('expire'));
		if (Number.isSafeInteger(expireSeconds) && expireSeconds > 0) {
			return ageMs <= 600_000 && expireSeconds * 1000 > nowMs + 30_000;
		}
	}
	return ageMs <= 90_000;
}
