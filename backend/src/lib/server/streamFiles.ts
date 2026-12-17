import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';

function streamDirectory(savePath: string): string {
	return path.join(path.dirname(savePath), '.veloce', 'streams', path.basename(savePath));
}

async function checkedDirectory(savePath: string): Promise<string> {
	const directory = streamDirectory(savePath);
	const parent = path.dirname(savePath);
	const expected = path.join(await realpath(parent), path.relative(parent, directory));
	if (await realpath(directory) !== expected) throw new Error('The stream workspace points outside its download folder.');
	return directory;
}

export async function prepareStreamFile(savePath: string): Promise<string> {
	await mkdir(streamDirectory(savePath), { recursive: true });
	const directory = await checkedDirectory(savePath);
	const name = path.basename(savePath);
	for (const entry of await readdir(path.dirname(savePath), { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.startsWith(name)) continue;
		if (!/^\.(?:ytdl|part(?:-Frag\d+(?:\.part)?)?)$/.test(entry.name.slice(name.length))) continue;
		const target = path.join(directory, entry.name);
		if (!(await fileExists(target))) await rename(path.join(path.dirname(savePath), entry.name), target);
	}
	return path.join(directory, name);
}

async function fileExists(file: string): Promise<boolean> {
	try {
		await lstat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

export async function hasStreamFiles(savePath: string): Promise<boolean> {
	try {
		return (await readdir(await checkedDirectory(savePath))).length > 0;
	} catch {
		return false;
	}
}

export async function removeStreamFiles(savePath: string): Promise<void> {
	try {
		await rm(await checkedDirectory(savePath), { recursive: true, force: true });
	} catch { /* The workspace may already be gone. */ }
}

export async function publishStreamFile(staged: string, savePath: string): Promise<void> {
	if (await fileExists(savePath)) throw new Error('A file already exists at the download destination.');
	await rename(staged, savePath);
	await removeStreamFiles(savePath);
}
