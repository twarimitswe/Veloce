import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { startMergedYtDlpDownload } from '../src/lib/server/extractor';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', async (importOriginal) => ({
	...(await importOriginal<typeof import('child_process')>()),
	spawn,
	spawnSync: vi.fn(() => ({ status: 0 }))
}));

it('probes with real progress, backs off on throttling, and removes cancelled waiters', async () => {
	const folder = await mkdtemp(path.join(tmpdir(), 'veloce-worker-test-'));
	const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
	const children: Array<EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }> = [];
	spawn.mockImplementation(() => {
		const child = new EventEmitter();
		const process = Object.assign(child, {
			stdout: new EventEmitter(),
			stderr: new EventEmitter(),
			killed: false,
			kill() { this.killed = true; queueMicrotask(() => child.emit('close', null)); }
		});
		children.push(process);
		return process;
	});
	const starts = vi.fn(async (_id: number) => {});
	const jobs = Array.from({ length: 4 }, (_, id) =>
		startMergedYtDlpDownload('https://cdn.example/stream.m3u8', path.join(folder, id + '.mp4'), {
			publicStream: true,
			onStart: () => starts(id)
		})
	);
	try {
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
		expect(starts.mock.calls).toEqual([[0]]);
		jobs[1].proc.kill();
		await expect(jobs[1].promise).resolves.toEqual({ ok: false, error: 'cancelled' });
		const progress = (bytes: number) => children[0].stdout.emit('data', `veloce-progress\t${bytes}\t2000\tNA\t100\t10\n`);
		progress(100);
		clock.mockReturnValue(8_000);
		progress(900);
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
		expect(starts.mock.calls).toEqual([[0], [2]]);
		children[1].stdout.emit('data', '[download] Got error: HTTP Error 429: Too Many Requests. Retrying fragment 3 (1/4)...\n');
		jobs[0].proc.kill();
		await jobs[0].promise;
		expect(spawn).toHaveBeenCalledTimes(2);
		jobs[2].proc.kill();
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
		expect(starts.mock.calls.at(-1)).toEqual([3]);
		expect(spawn.mock.calls[2][1]).toEqual(expect.arrayContaining([
			'--concurrent-fragments', '1', '--fragment-retries', '4', '--abort-on-unavailable-fragments'
		]));
	} finally {
		for (const { proc } of jobs) proc.kill();
		await Promise.allSettled(jobs.map(({ promise }) => promise));
		clock.mockRestore();
		await rm(folder, { recursive: true, force: true });
	}
});

it('hides legacy fragments and publishes only after the resumed merge succeeds', async () => {
	const folder = await mkdtemp(path.join(tmpdir(), 'veloce-hidden-stream-'));
	const final = path.join(folder, 'episode.mp4');
	await writeFile(final + '.part', 'saved');
	await writeFile(final + '.ytdl', 'checkpoint');
	await writeFile(final + '.part-Frag2.part', 'fragment');
	await writeFile(final + '.part.backup', 'unrelated');
	const child = new EventEmitter();
	const retryChild = new EventEmitter();
	let retry: ReturnType<typeof startMergedYtDlpDownload> | undefined;
	spawn.mockClear().mockReturnValue(child);
	const options = { publicStream: true };
	const job = startMergedYtDlpDownload('https://cdn.example/stream.m3u8', final, options);
	try {
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
		const args: string[] = spawn.mock.calls[0][1];
		expect(args[args.indexOf('--postprocessor-args') + 1]).toBe('Merger+ffmpeg_o:-copyts -shortest -c:a aac');
		const staged = args[args.indexOf('-o') + 1];
		expect(staged).toBe(path.join(folder, '.veloce', 'streams', 'episode.mp4', 'episode.mp4'));
		expect((await readdir(folder)).sort()).toEqual(['.veloce', 'episode.mp4.part.backup']);
		expect(await readFile(staged + '.part', 'utf8')).toBe('saved');
		child.emit('close', 1);
		await expect(job.promise).resolves.toMatchObject({ ok: false });
		expect(await readFile(staged + '.ytdl', 'utf8')).toBe('checkpoint');
		expect(await readFile(staged + '.part-Frag2.part', 'utf8')).toBe('fragment');

		spawn.mockReturnValue(retryChild);
		retry = startMergedYtDlpDownload('https://cdn.example/stream.m3u8', final, options);
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
		await writeFile(staged, 'finished video');
		retryChild.emit('close', 0);
		await expect(retry.promise).resolves.toEqual({ ok: true });
		expect(await readFile(final, 'utf8')).toBe('finished video');
		expect(await readdir(path.dirname(path.dirname(staged)))).toEqual([]);
	} finally {
		child.emit('close', 1);
		retryChild.emit('close', 1);
		await Promise.allSettled([job.promise, retry?.promise]);
		await rm(folder, { recursive: true, force: true });
	}
});
