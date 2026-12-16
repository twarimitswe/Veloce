import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../static/anikoto-batch.js', import.meta.url), 'utf8');
const first = 'https://anikototv.bz/watch/fixture';
const second = first + '-season-2';
const open = first + '/ep-2';
const events = () => {
	const listeners = new Set();
	return {
		addListener: (fn) => listeners.add(fn),
		removeListener: (fn) => listeners.delete(fn),
		emit: (...args) => [...listeners].forEach((fn) => fn(...args))
	};
};

function storage() {
	const data = {};
	return {
		get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, structuredClone(data[key])])),
		set: async (values) => Object.assign(data, structuredClone(values)),
		remove: async (key) => delete data[key]
	};
}

function fixture(t, unavailable = new Set(), pages = new Map()) {
	const env = { URL, crypto, setTimeout, clearTimeout, console };
	runInNewContext(script, env);
	const tabs = new Map([[1, open]]);
	const updates = events();
	const removed = events();
	const screened = [];
	const queued = [];
	const downloads = {};
	const local = storage();
	let lastTab = 1;
	const catalog = {
		[first]: { title: 'Fixture', episodes: [first + '/ep-1', open], seasons: [{ url: second, relation: 'sequel' }] },
		[second]: { title: 'Fixture Season 2', episodes: [second + '/ep-1'], seasons: [] }
	};
	const batch = env.__veloceCreateAnikotoBatch({
		api: {
			storage: { local, session: storage(), onChanged: events() },
			alarms: { create: async () => {}, clear: async () => {}, onAlarm: events() },
			tabs: {
				onUpdated: updates, onRemoved: removed,
				get: async (id) => ({ id, url: tabs.get(id) }),
				create: async ({ url, active }) => {
					assert.equal(active, false);
					tabs.set(++lastTab, url);
					return { id: lastTab };
				},
				update: async (id, { url }) => {
					tabs.set(id, url);
					updates.emit(id, { status: 'complete' }, { url });
				},
				remove: async (id) => { tabs.delete(id); removed.emit(id); }
			},
			scripting: { executeScript: async ({ target, func, args: [url, options] }) => {
				if (func.name === 'readCatalogPage') {
					return [{ result: options ? null : catalog[url.replace(/\/ep-\d+$/, '')] }];
				}
				assert.equal(func.name, 'readEpisodePage');
				assert.equal(tabs.get(target.tabId), url);
				assert.equal(target.allFrames, undefined);
				screened.push({ tab: target.tabId, url });
				if (pages.has(url)) return [{ result: pages.get(url)(options) }];
				return [{ result: unavailable.has(url) ? null : {
					files: [{ url: 'https://cdn.example.test/720.mp4', label: '720p' }]
				} }];
			} }
		},
		ensureConnected: async () => true,
		getBaseDirectory: () => '/downloads',
		getDownloads: () => downloads,
		prepareFolders: async () => ({}),
		readPlayer: async () => ({ sources: [{ url: 'https://cdn.example.test/file.m3u8', height: 720 }] }),
		queueEpisode: async (payload) => {
			const id = String(queued.push(payload));
			downloads[id] = { status: 'queued' };
			return { id };
		}
	});
	const submit = async (allSeasons, quality = 1080) => {
		const plan = await batch.preview(1, open, allSeasons, 1080);
		assert(plan.id, plan.error);
		return batch.confirm(1, open, plan.id, false, quality, '/downloads');
	};
	const finished = async () => {
		for (let i = 0; i < 70; i++) {
			const [group] = await batch.groups();
			if (group?.finished) return group;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.fail('Batch did not finish');
	};
	t.after(() => assert.deepEqual([...tabs.keys()], [1]));
	return { submit, finished, screened, queued, batch, local };
}

test('all episodes reuse the open episode and retry failed episodes without queuing the active job twice', async (t) => {
	const unavailable = new Set([first + '/ep-1']);
	const { submit, finished, screened, queued } = fixture(t, unavailable);
	assert.equal((await submit(false)).count, 2);
	const before = await finished();
	assert.equal(before.episodes[0].outcome, 'unavailable');
	unavailable.clear();
	assert.equal((await submit(false, 0)).retrying, true);
	const after = await finished();
	assert.equal(after.id, before.id);
	assert(after.episodes.every((episode) => episode.jobId));
	assert.deepEqual(queued.map(({ pageUrl }) => pageUrl), [open, first + '/ep-1']);
	assert.deepEqual(screened.map(({ tab }) => tab), [2, 1, 3]);
});

test('an existing matching batch supplies its active job to the newer row', async (t) => {
	const { batch, local, submit, finished } = fixture(t);
	await submit(false);
	const original = await finished();
	const key = 'veloce_anikoto_batch';
	const older = (await local.get(key))[key];
	const duplicate = structuredClone(older);
	duplicate.id = 'newer';
	duplicate.episodes[1].jobId = undefined;
	for (const episode of duplicate.episodes) episode.quality = 0;
	await local.set({ [key]: duplicate, [key + '-history']: [older] });
	const [current, history] = await batch.groups();
	assert.equal(current.episodes[1].jobId, original.episodes[1].jobId);
	assert.equal(current.hidden, false);
	assert.equal(history.hidden, true);
});

test('related seasons use a top-level catalog fallback and share one background episode tab', async (t) => {
	const { submit, finished, screened, queued } = fixture(t);
	assert.equal((await submit(true)).count, 3);
	assert((await finished()).episodes.every((episode) => episode.jobId));
	assert.deepEqual(screened.map(({ tab }) => tab), [3, 1, 3]);
	assert.deepEqual(queued.map(({ seasonFolders }) => seasonFolders.season), ['Fixture', 'Fixture', 'Fixture Season 2']);
});

test('tries an alternate server when the default has no usable formats and retains a per-episode reason', async (t) => {
	const attempts = [];
	const pages = new Map([
		[first + '/ep-1', (attempted) => {
			attempts.push([...attempted]);
			return attempted.includes('default')
				? { frame: 'https://megaplay.buzz/stream/fixture', server: 'alternate' }
				: { playerHost: 'other-player.example', server: 'default', alternatives: true };
		}],
		[open, () => ({ browserLinks: true })]
	]);
	const { submit, finished, queued } = fixture(t, new Set(), pages);
	assert.equal((await submit(false)).count, 2);
	const result = await finished();
	assert.deepEqual(attempts, [[], ['default']]);
	assert.equal(queued[0].pageUrl, first + '/ep-1');
	assert.equal(result.episodes[1].outcome, 'unavailable');
	assert.match(result.episodes[1].error, /only exposed provider pages/);
});
