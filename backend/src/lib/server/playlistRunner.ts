import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { mkdir, rename, stat } from 'fs/promises';
import crypto from 'crypto';
import { and, desc, eq, inArray, not } from 'drizzle-orm';
import { db } from './db';
import { playlistJobs } from './db/schema';
import { resolvePlaylist, extractMediaWithFormat, isManifestFormatUrl, type PlaylistEntry } from './extractor';
import {
	type PlaylistFormatSettings,
	defaultPlaylistFormatSettings,
	formatAttemptsForTrack,
	parsePlaylistFormatSettings
} from './playlistSettings';
import { findCompletedTrackFile, isPreparedTrackFresh, isTrackCompleteOnDisk, parseFailedIndices, playlistFilesByStem, prepareResumePosition, repairPlaylistPosition, trackStem } from './playlistTrack';
import { isSafeDownloadUrl, sanitizeFileName, sanitizeFolderName } from './util';
import { removeResumeSidecars } from './resumePaths';

export type PlaylistRuntime = {
	baseDirectory: string;
	defaultThreads: number;
	maxRateBytes: number;
	engineQuiet: boolean;
	playlistFormats: PlaylistFormatSettings;
};

type PlaylistIntent = 'normal' | 'paused' | 'cancelled';

type RunningPlaylist = {
	intent: PlaylistIntent;
	engineProc: ChildProcess | null;
	extraction: AbortController;
	runtime: PlaylistRuntime;
	broadcast: BroadcastFn;
};

const runningPlaylists = new Map<string, RunningPlaylist>();
const playlistQueue: string[] = [];
let playlistWorkerActive = false;

type BroadcastFn = (obj: unknown, progressKey?: string) => void;

function playlistDir(baseDir: string, folderName: string): string | null {
	const root = path.resolve(baseDir);
	const target = path.resolve(root, 'playlists', sanitizeFolderName(folderName));
	const rel = path.relative(root, target);
	if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
	return target;
}

import { buildEngineCliArgs, coreEngineBinaryPath } from './engineCli';

function broadcastPlaylist(
	broadcast: BroadcastFn,
	row: typeof playlistJobs.$inferSelect,
	extra: Record<string, unknown> = {}
) {
	const current = (extra.currentIndex as number | undefined) ?? row.currentIndex;
	const total = row.totalTracks;
	const title = row.title || 'Playlist';
	broadcast({
		type: 'PLAYLIST_UPDATE',
		playlistId: row.id,
		fileName: `${title} (${current}/${total} tracks)`,
		status: (extra.status as string) ?? row.status,
		current,
		total,
		completed: (extra.completedTracks as number | undefined) ?? row.completedTracks,
		failed: (extra.failedTracks as number | undefined) ?? row.failedTracks,
		downloaded: (extra.downloadedBytes as number | undefined) ?? row.downloadedBytes ?? 0,
		totalBytes: (extra.totalBytes as number | undefined) ?? row.totalBytes ?? 0,
		speedBps: (extra.speedBps as number | undefined) ?? 0,
		etaSecs: (extra.etaSecs as number | undefined) ?? 0,
		trackTitle: (extra.currentTrackTitle as string | undefined) ?? row.currentTrackTitle ?? '',
		saveDir: row.saveDir,
		error: (extra.error as string | undefined) ?? row.error ?? undefined,
		isPlaylist: true
	}, extra.speedBps !== undefined ? `playlist:${row.id}` : undefined);
}

async function patchJob(id: string, patch: Partial<typeof playlistJobs.$inferInsert>) {
	await db.update(playlistJobs).set(patch).where(eq(playlistJobs.id, id));
}

async function finishPlaylistJob(
	playlistId: string,
	ctx: RunningPlaylist,
	row: typeof playlistJobs.$inferSelect,
	patch: Partial<typeof playlistJobs.$inferInsert>
) {
	await patchJob(playlistId, patch);
	runningPlaylists.delete(playlistId);
	if (patch.status === 'completed') {
		ctx.broadcast({
			type: 'PLAYLIST_FINISHED',
			playlistId,
			title: row.title,
			saveDir: row.saveDir,
			completed: (patch.completedTracks as number | undefined) ?? row.completedTracks,
			failed: (patch.failedTracks as number | undefined) ?? row.failedTracks,
			total: row.totalTracks
		});
	} else {
		await db.delete(playlistJobs).where(eq(playlistJobs.id, playlistId));
		ctx.broadcast({ type: 'PLAYLIST_REMOVED', playlistId });
	}
}

function markTrackFailed(failedIndices: number[], index: number): number[] {
	if (failedIndices.includes(index)) return failedIndices;
	return [...failedIndices, index];
}

async function resolveTrackMedia(url: string, formats: string[], signal: AbortSignal) {
	if (!isSafeDownloadUrl(url).ok) return null;
	for (const format of formats) {
		if (signal.aborted) return null;
		const candidate = await extractMediaWithFormat(url, format, { signal, publicYoutubeFirst: true });
		if (candidate && !isManifestFormatUrl(candidate.url) && isSafeDownloadUrl(candidate.url).ok) {
			return { ...candidate, resolvedAt: performance.now() };
		}
	}
	return null;
}

async function publishTrack(stagedPath: string, finalPath: string): Promise<boolean> {
	if (!isTrackCompleteOnDisk(stagedPath)) {
		removeResumeSidecars(stagedPath);
		return false;
	}
	try {
		if (!isTrackCompleteOnDisk(finalPath)) {
			const existing = await stat(finalPath).catch(() => null);
			if (existing?.isFile()) {
				await rename(finalPath, path.join(path.dirname(stagedPath), `invalid-${crypto.randomUUID()}${path.extname(finalPath)}`));
				removeResumeSidecars(finalPath);
			}
			await rename(stagedPath, finalPath);
		}
		removeResumeSidecars(stagedPath);
		return true;
	} catch (error) {
		console.warn('[Veloce] Could not publish playlist track:', error);
		return false;
	}
}

function runEngine(
	playlistId: string,
	trackKey: string,
	url: string,
	savePath: string,
	referer: string | undefined,
	runtime: PlaylistRuntime,
	onProgress: (downloaded: number, total: number, speedBps: number, etaSecs: number) => void
): Promise<'completed' | 'paused' | 'cancelled' | 'error'> {
	return new Promise((resolve) => {
		const proc = spawn(coreEngineBinaryPath(), buildEngineCliArgs({
			id: trackKey,
			url,
			savePath,
			threads: runtime.defaultThreads,
			maxRateBytes: runtime.maxRateBytes,
			engineQuiet: runtime.engineQuiet,
			referer
		}), { stdio: ['ignore', 'pipe', 'inherit'] });

		const run = runningPlaylists.get(playlistId);
		if (run) run.engineProc = proc;

		let lineBuffer = '';
		let failure: string | undefined;
		let settled = false;
		const finish = (v: 'completed' | 'paused' | 'cancelled' | 'error') => {
			if (settled) return;
			settled = true;
			const r = runningPlaylists.get(playlistId);
			if (r) r.engineProc = null;
			resolve(v);
		};

		proc.stdout?.on('data', (chunk) => {
			lineBuffer += chunk.toString();
			const lines = lineBuffer.split('\n');
			lineBuffer = lines.pop()!;
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const p = JSON.parse(line);
					if (p.type === 'progress') {
						onProgress(p.downloaded ?? 0, p.total ?? 0, p.speed_bps ?? 0, p.eta_secs ?? 0);
					} else if (p.type === 'fatal' && typeof p.error === 'string') {
						failure = p.error.replace(/https?:\/\/\S+/gi, '[URL]');
					}
				} catch { /* ignore */ }
			}
		});

		proc.on('error', (error) => {
			console.warn(`[Veloce] Playlist engine launch failed for ${trackKey}: ${error.message}`);
			finish('error');
		});
		proc.on('close', (code) => {
			const intent = runningPlaylists.get(playlistId)?.intent ?? 'normal';
			if (intent === 'cancelled') finish('cancelled');
			else if (intent === 'paused') finish('paused');
			else {
				if (code !== 0) console.warn(`[Veloce] Playlist transfer failed for ${trackKey}: ${failure ?? `engine exited with code ${code}`}`);
				finish(code === 0 ? 'completed' : 'error');
			}
		});
	});
}

function safeOrigin(referer: string): string {
	try {
		return new URL(referer).origin;
	} catch {
		return referer;
	}
}

async function runPlaylistJob(playlistId: string): Promise<void> {
	const ctx = runningPlaylists.get(playlistId);
	if (!ctx) return;

	const rows = await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId));
	let row = rows[0];
	if (!row) {
		runningPlaylists.delete(playlistId);
		return;
	}

	const entries = (row.entries as PlaylistEntry[]) ?? [];
	const settings = parsePlaylistFormatSettings(row.settings ?? defaultPlaylistFormatSettings());
	const formats = formatAttemptsForTrack(settings);
	const nextMedia = new Map<number, ReturnType<typeof resolveTrackMedia>>();
	let lastTrackFinished: number | undefined;
	const savedFiles = playlistFilesByStem(row.saveDir);
	const repaired = repairPlaylistPosition(entries, row.saveDir, row.currentIndex, parseFailedIndices(row.failedIndices), savedFiles);
	const resumed = prepareResumePosition(entries, row.saveDir, repaired.index, repaired.completed, repaired.failedIndices, savedFiles);
	let { index, completed, failedIndices } = resumed;
	let failed = failedIndices.length;
	if (repaired.index < row.currentIndex) {
		console.info(`[Veloce] Playlist ${playlistId}: rechecking tracks from ${repaired.index + 1} after finding an incomplete file or manifest.`);
	}
	if (index !== row.currentIndex || completed !== row.completedTracks || failed !== row.failedTracks) {
		await patchJob(playlistId, { currentIndex: index, completedTracks: completed, failedTracks: failed, failedIndices });
		row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId)))[0]!;
	}

	await patchJob(playlistId, { status: 'downloading', error: null });
	row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId)))[0]!;
	broadcastPlaylist(ctx.broadcast, row, { status: 'downloading' });

	while (index < entries.length) {
		const run = runningPlaylists.get(playlistId);
		if (!run) break;

		if (run.intent === 'cancelled') {
			await finishPlaylistJob(playlistId, ctx, row, {
				status: 'cancelled',
				currentIndex: index,
				completedTracks: completed,
				failedTracks: failed,
				failedIndices
			});
			return;
		}
		if (run.intent === 'paused') {
			await patchJob(playlistId, {
				status: 'paused',
				currentIndex: index,
				completedTracks: completed,
				failedTracks: failed,
				failedIndices
			});
			row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId)))[0]!;
			broadcastPlaylist(ctx.broadcast, row, { status: 'paused' });
			runningPlaylists.delete(playlistId);
			return;
		}

		const entry = entries[index];
		const stem = trackStem(entry, index);
		const trackTitle = entry.title || `Track ${index + 1}`;

		for (const position of nextMedia.keys()) {
			if (position < index) nextMedia.delete(position);
		}
		if (failedIndices.includes(index)) {
			index++;
			await patchJob(playlistId, { currentIndex: index, failedIndices });
			continue;
		}

		if (savedFiles.get(stem)?.some(isTrackCompleteOnDisk)) {
			completed++;
			index++;
			await patchJob(playlistId, { currentIndex: index, completedTracks: completed, failedIndices });
			row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId)))[0]!;
			broadcastPlaylist(ctx.broadcast, row, { currentIndex: index, completedTracks: completed, failedTracks: failed });
			continue;
		}

		await patchJob(playlistId, { currentIndex: index, currentTrackTitle: trackTitle, downloadedBytes: 0, totalBytes: 0 });

		const lookupStarted = performance.now();
		const pending = nextMedia.get(index);
		const currentLookup = pending ?? resolveTrackMedia(entry.url, formats, run.extraction.signal);
		nextMedia.delete(index);
		for (const position of [index + 1, index + 2]) {
			const following = entries[position];
			if (!following || failedIndices.includes(position) || nextMedia.has(position)) continue;
			if (savedFiles.get(trackStem(following, position))?.some(isTrackCompleteOnDisk)) continue;
			nextMedia.set(position, resolveTrackMedia(following.url, formats, run.extraction.signal).catch(() => null));
		}
		const prepared = await currentLookup;
		const prefetched = prepared && isPreparedTrackFresh(prepared.url, performance.now() - prepared.resolvedAt)
			&& pending !== undefined;
		const media = pending && !prefetched
			? await resolveTrackMedia(entry.url, formats, run.extraction.signal) : prepared;
		const waitMs = Math.round(performance.now() - lookupStarted);
		if (run.intent !== 'normal') continue;

		if (!media) {
			console.warn(`[Veloce] Playlist ${playlistId}: track ${index + 1} could not resolve a playable audio/video URL.`);
			failedIndices = markTrackFailed(failedIndices, index);
			failed++;
			index++;
			await patchJob(playlistId, { currentIndex: index, failedTracks: failed, failedIndices });
			row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId)))[0]!;
			broadcastPlaylist(ctx.broadcast, row, { currentIndex: index, failedTracks: failed, completedTracks: completed });
			continue;
		}

		const fileName = sanitizeFileName(`${stem}${media.ext.startsWith('.') ? media.ext : '.' + media.ext}`);
		const fullPath = path.join(row.saveDir, fileName);
		const stagingDir = path.join(row.saveDir, '.veloce', playlistId);
		await mkdir(stagingDir, { recursive: true });
		const stagedPath = path.join(stagingDir, fileName);

		if (isTrackCompleteOnDisk(fullPath)) {
			completed++;
			index++;
			await patchJob(playlistId, { currentIndex: index, completedTracks: completed, failedIndices });
			continue;
		}

		row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId)))[0]!;
		broadcastPlaylist(ctx.broadcast, row, { currentIndex: index, currentTrackTitle: trackTitle, completedTracks: completed, failedTracks: failed });

		const gapMs = lastTrackFinished === undefined ? null : Math.round(performance.now() - lastTrackFinished);
		console.info(`[Veloce] Playlist ${playlistId}: track ${index + 1} engine start, lookup_wait_ms=${waitMs} lookahead=${Boolean(prefetched)}${gapMs === null ? '' : ` handoff_ms=${gapMs}`}`);
		const result = await runEngine(
			playlistId,
			`${playlistId}-t${index}`,
			media.url,
			stagedPath,
			row.referer ?? undefined,
			{ ...run.runtime, defaultThreads: row.threads },
			(downloaded, total, speedBps, etaSecs) => {
				if (runningPlaylists.get(playlistId)?.intent !== 'normal') return;
				void patchJob(playlistId, { downloadedBytes: downloaded, totalBytes: total }).catch((error) => {
					console.error(`[Veloce] Could not save progress for playlist ${playlistId}:`, error);
				});
				broadcastPlaylist(ctx.broadcast, row, {
					downloadedBytes: downloaded,
					totalBytes: total,
					speedBps,
					etaSecs,
					currentTrackTitle: trackTitle
				});
			}
		);
		lastTrackFinished = performance.now();

		if (result === 'paused' || result === 'cancelled') {
			if (result === 'cancelled') {
				await finishPlaylistJob(playlistId, ctx, row, {
					status: 'cancelled',
					currentIndex: index,
					completedTracks: completed,
					failedTracks: failed,
					failedIndices
				});
			} else {
				await patchJob(playlistId, {
					status: 'paused',
					currentIndex: index,
					completedTracks: completed,
					failedTracks: failed,
					failedIndices
				});
				row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, playlistId)))[0]!;
				broadcastPlaylist(ctx.broadcast, row, { status: 'paused' });
				runningPlaylists.delete(playlistId);
			}
			return;
		}

		if (result === 'completed' && await publishTrack(stagedPath, fullPath)) {
			completed++;
		} else {
			if (result === 'completed') console.warn(`[Veloce] Playlist ${playlistId} track ${index + 1} did not produce a playable file.`);
			failedIndices = markTrackFailed(failedIndices, index);
			failed++;
		}

		index++;
		await patchJob(playlistId, {
			currentIndex: index,
			completedTracks: completed,
			failedTracks: failed,
			failedIndices,
			downloadedBytes: 0,
			totalBytes: 0
		});
	}

	await finishPlaylistJob(playlistId, ctx, row, {
		status: 'completed',
		currentIndex: index,
		completedTracks: completed,
		failedTracks: failed,
		failedIndices
	});
}

function pumpPlaylistQueue() {
	if (playlistWorkerActive) return;
	const nextId = playlistQueue.shift();
	if (!nextId) return;
	const ctx = runningPlaylists.get(nextId);
	if (!ctx) {
		pumpPlaylistQueue();
		return;
	}
	playlistWorkerActive = true;
	void runPlaylistJob(nextId).finally(() => {
		playlistWorkerActive = false;
		pumpPlaylistQueue();
	});
}

export function schedulePlaylistJob(playlistId: string, runtime: PlaylistRuntime, broadcast: BroadcastFn) {
	if (runningPlaylists.has(playlistId)) return;
	runningPlaylists.set(playlistId, { intent: 'normal', engineProc: null, extraction: new AbortController(), runtime, broadcast });
	playlistQueue.push(playlistId);
	pumpPlaylistQueue();
}

export function pausePlaylistJob(playlistId: string) {
	const run = runningPlaylists.get(playlistId);
	if (run) {
		run.intent = 'paused';
		run.extraction.abort();
		run.engineProc?.kill('SIGTERM');
		return;
	}
	void patchJob(playlistId, { status: 'paused' });
}

export async function cancelPlaylistJob(playlistId: string, broadcast: BroadcastFn) {
	const run = runningPlaylists.get(playlistId);
	if (run) {
		run.intent = 'cancelled';
		run.extraction.abort();
		run.engineProc?.kill('SIGTERM');
		return;
	}
	await db.delete(playlistJobs).where(eq(playlistJobs.id, playlistId));
	broadcast({ type: 'PLAYLIST_REMOVED', playlistId });
}

export async function resumePlaylistJob(playlistId: string, runtime: PlaylistRuntime, broadcast: BroadcastFn) {
	if (runningPlaylists.has(playlistId)) return;
	const row = await getPlaylistJob(playlistId);
	if (!row || row.status === 'completed' || row.status === 'cancelled') return;
	await patchJob(playlistId, { status: 'queued' });
	schedulePlaylistJob(playlistId, runtime, broadcast);
}

export async function queuePlaylistDownload(opts: {
	macAddress: string;
	playlistUrl: string;
	referer?: string;
	baseDir: string;
	threads: number;
	formatSettings: PlaylistFormatSettings;
	runtime: PlaylistRuntime;
	broadcast: BroadcastFn;
}): Promise<{ ok: true; playlistId: string; total: number; title: string; saveDir: string } | { ok: false; error: string }> {
	const active = await db.select().from(playlistJobs)
		.where(and(
			eq(playlistJobs.deviceId, opts.macAddress),
			eq(playlistJobs.playlistUrl, opts.playlistUrl),
			inArray(playlistJobs.status, ['queued', 'downloading', 'paused'])
		))
		.limit(1);
	if (active[0]) {
		const row = active[0];
		if (row.status === 'paused' || row.status === 'queued') {
			schedulePlaylistJob(row.id, opts.runtime, opts.broadcast);
		}
		return { ok: true, playlistId: row.id, total: row.totalTracks, title: row.title, saveDir: row.saveDir };
	}

	const pl = await resolvePlaylist(opts.playlistUrl);
	if (!pl?.entries.length) {
		return { ok: false, error: 'No playlist entries found (or not a playlist).' };
	}

	if (pl.entries.length > 100) {
		console.warn(`[Veloce] Large playlist (${pl.entries.length} tracks) — sequential download may take a while.`);
	}

	const dirPath = playlistDir(opts.baseDir, pl.title);
	if (!dirPath) return { ok: false, error: 'Invalid playlist folder path.' };

	await mkdir(dirPath, { recursive: true });

	const id = crypto.randomUUID();
	await db.insert(playlistJobs).values({
		id,
		deviceId: opts.macAddress,
		playlistUrl: opts.playlistUrl,
		title: pl.title,
		saveDir: dirPath,
		status: 'queued',
		currentIndex: 0,
		totalTracks: pl.entries.length,
		completedTracks: 0,
		failedTracks: 0,
		failedIndices: [],
		entries: pl.entries,
		settings: opts.formatSettings,
		referer: opts.referer ?? null,
		threads: opts.threads,
		downloadedBytes: 0,
		totalBytes: 0,
		createdAt: new Date()
	});

	const row = (await db.select().from(playlistJobs).where(eq(playlistJobs.id, id)))[0];
	if (row) broadcastPlaylist(opts.broadcast, row, { status: 'queued' });

	return { ok: true, playlistId: id, total: pl.entries.length, title: pl.title, saveDir: dirPath };
}

export async function listPlaylistJobs() {
	return db.select().from(playlistJobs)
		.where(not(inArray(playlistJobs.status, ['cancelled'])))
		.orderBy(desc(playlistJobs.createdAt));
}

export function isActivePlaylistJob(id: string): boolean {
	return runningPlaylists.has(id);
}

export async function getPlaylistJob(id: string) {
	const rows = await db.select().from(playlistJobs).where(eq(playlistJobs.id, id));
	return rows[0] ?? null;
}

export function getPlaylistTrackDetails(row: typeof playlistJobs.$inferSelect) {
	const files = playlistFilesByStem(row.saveDir);
	const failed = new Set(parseFailedIndices(row.failedIndices));
	return (row.entries as PlaylistEntry[]).map((entry, index) => {
		const title = entry.title || `Track ${index + 1}`;
		const file = files.get(trackStem(entry, index))?.find(isTrackCompleteOnDisk);
		let status = 'queued';
		if (file) status = 'completed';
		else if (row.status === 'downloading' && index === row.currentIndex) status = 'downloading';
		else if (row.status === 'paused' && index === row.currentIndex) status = 'paused';
		else if (failed.has(index) || index < row.currentIndex || row.status === 'completed') status = 'failed';
		return { index, title, status };
	});
}

export function getPlaylistTrackFile(row: typeof playlistJobs.$inferSelect, index: number) {
	const entry = (row.entries as PlaylistEntry[])[index];
	return entry ? findCompletedTrackFile(row.saveDir, trackStem(entry, index)) : null;
}
