// Run with node --test backend/tests/frontend.browser.test.mjs and Playwright Chromium installed.
// Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to test with an existing Chromium binary.
// If Playwright is installed outside the project, pass its node_modules directory in NODE_PATH.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
	try {
		return require('playwright');
	} catch (error) {
		throw new Error('Install Playwright with a Chromium browser, or set NODE_PATH to a Playwright installation.', { cause: error });
	}
})();
const repo = fileURLToPath(new URL('../..', import.meta.url));
const components = {
	dashboard: 'backend/src/routes/+page.svelte',
	desktop: 'desktop/src/App.svelte',
	popup: 'extension/src/routes/+page.svelte'
};
let server, browser, origin, cacheDir;

before(async () => {
	cacheDir = await mkdtemp(join(tmpdir(), 'veloce-frontend-'));
	server = await createServer({
		configFile: false,
		root: join(repo, 'backend'),
		cacheDir,
		resolve: {
			alias: { $lib: join(repo, 'extension/src/lib') },
			dedupe: ['svelte']
		},
		optimizeDeps: { noDiscovery: true, include: [] },
		server: { host: '127.0.0.1', port: 0, hmr: false, ws: false, fs: { allow: [repo] } },
		plugins: [svelte(), {
			name: 'veloce-frontend-fixtures',
			resolveId(id) {
				if (id.startsWith('/fixtures/') || id.startsWith('@tauri-apps/api/')) return '\0' + id;
			},
			load(id) {
				if (id === '\0@tauri-apps/api/core') return 'export const invoke = (...args) => window.tauri.invoke(...args);';
				if (id === '\0@tauri-apps/api/event') return 'export const listen = (...args) => window.tauri.listen(...args);';
				if (!id.startsWith('\0/fixtures/')) return;
				const name = id.slice('\0/fixtures/'.length).replace('.js', '');
				if (!Object.hasOwn(components, name)) return;
				const popupConnection = name === 'popup'
					? `import { wsClient } from '/@fs/${join(repo, 'extension/src/lib/wsClient.ts')}'; wsClient.connect();`
					: '';
				return `import { mount, unmount } from 'svelte';
					import Component from '/@fs/${join(repo, components[name])}';
					${popupConnection}
					const app = mount(Component, { target: document.body });
					window.dispose = () => unmount(app);`;
			}
		}]
	});
	await server.listen();
	origin = `http://127.0.0.1:${server.httpServer.address().port}`;
	browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
});

after(async () => {
	await browser?.close();
	await server?.close();
	if (cacheDir) await rm(cacheDir, { recursive: true });
});

async function open(t, surface, init) {
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	page.on('pageerror', (error) => t.diagnostic(String(error)));
	t.after(() => page.close());
	await page.addInitScript(init);
	await page.route((url) => url.origin === origin && url.pathname === '/', (route) => route.fulfill({
		contentType: 'text/html',
		body: `<div></div><script type="module" src="/fixtures/${surface}.js"></script>`
	}));
	await page.goto(origin);
	await page.waitForFunction(() => typeof window.dispose === 'function');
	return page;
}

test('Anikoto combines site and player qualities and keeps a rejected download open', async (t) => {
	const page = await browser.newPage();
	t.after(() => page.close());
	await page.route('https://anikototv.bz/watch/fixture/ep-1', (route) => route.fulfill({
		contentType: 'text/html',
		body: '<h1>Fixture</h1><div id="player-wrapper"><div id="player"><iframe src="https://megaplay.buzz/stream/fixture"></iframe></div></div>' +
			'<div id="w-servers"><a class="mapper-dl-chip mapper-dl-grp-toggle" href="#">Kiwi Sub</a>' +
			'<a class="mapper-dl-chip" href="https://cdn.example.test/file.mp4">720p</a>' +
			'<a class="mapper-dl-chip" href="https://provider.example.test/link" target="_blank">480p</a></div>'
	}));
	await page.route('https://megaplay.buzz/**', (route) => route.fulfill({ body: '' }));
	await page.goto('https://anikototv.bz/watch/fixture/ep-1');
	await page.evaluate(() => {
		window.requests = [];
		window.__veloceRegisterSite = (_id, create) => {
			const site = create({
				captureActive: () => true,
				openBatchDialog: () => {
					document.querySelector('section')?.remove();
					const menu = document.createElement('section');
					const footer = menu.appendChild(document.createElement('footer'));
					document.body.appendChild(menu);
					return { menu, footer, isOpen: () => menu.isConnected, close: () => menu.remove() };
				},
				sendMessage: (message, done) => {
					if (message.action === 'singleFolder') return done({ folders: { series: 'Fixture', season: 'Fixture' } });
					if (message.type === 'VELOCE_ANIKOTO_PLAYER_SOURCES') return done({ sources: [
						{ url: 'https://cdn.example.test/master.m3u8?signature=fixture#veloce-height=1080', label: '1080p' },
						{ url: 'https://cdn.example.test/master.m3u8?signature=fixture#veloce-height=360', label: '360p' }
					] });
					if (message.action === 'download') {
						window.requests.push(message.payload);
						window.respond = done;
						return;
					}
					done({});
				}
			});
			document.addEventListener('click', site.handleDocumentClick, true);
		};
	});
	await page.addScriptTag({ path: join(repo, 'extension/static/sites/anikoto.js') });
	await page.getByText('Kiwi Sub', { exact: true }).click();
	assert.equal(await page.getByRole('button', { name: 'Download single' }).count(), 0);
	await page.getByText('720p', { exact: true }).click();
	await page.getByRole('button', { name: 'Download single' }).click();
	const picker = page.getByLabel('Quality');
	assert.deepEqual(await picker.locator('option').allTextContents(), ['360p', '480p', '720p', '1080p']);
	assert.equal(await picker.inputValue(), '2');
	await picker.selectOption({ label: '480p' });
	assert.equal(await page.getByRole('button', { name: 'Continue in browser' }).count(), 1);
	await picker.selectOption({ label: '1080p' });
	const download = page.getByRole('button', { name: 'Download', exact: true });
	await download.click();
	assert.equal(await download.isDisabled(), true);
	await page.evaluate(() => window.respond({ error: 'Could not create the season folder.' }));
	assert.equal(await page.getByRole('status').textContent(), 'Could not create the season folder.');
	await download.click();
	const payload = await page.evaluate(() => window.requests.at(-1));
	assert.equal(payload.url, 'https://cdn.example.test/master.m3u8?signature=fixture#veloce-height=1080');
	assert.equal(payload.directUrl, undefined);
	assert.equal(payload.referer, 'https://megaplay.buzz/stream/fixture');
	await page.evaluate(() => window.respond({ ok: true }));
	assert.equal(await download.count(), 0);
});

test('dashboard replaces stale rows, preserves unaffected DOM, and disposes reconnects', async (t) => {
	const page = await open(t, 'dashboard', () => {
		const schedule = window.setTimeout.bind(window);
		window.setTimeout = (callback, delay, ...args) => schedule(callback, delay === 2000 ? 30 : delay, ...args);
		window.sockets = [];
		const nativeSocket = window.WebSocket;
		window.WebSocket = class {
			static OPEN = 1;
			constructor(url, protocols) {
				if (new URL(url).pathname !== '/ws') return new nativeSocket(url, protocols);
				this.url = url;
				window.sockets.push(this);
				queueMicrotask(() => this.onopen?.());
			}
			close() { queueMicrotask(() => this.onclose?.()); }
		};
		window.emit = (data) => window.sockets.at(-1).onmessage({ data: JSON.stringify(data) });
	});
	assert.match(await page.evaluate(() => window.sockets[0].url), /^ws:\/\/127\.0\.0\.1:\d+\/ws$/);
	const old = { downloadId: 'old', fileName: 'old.mp4', status: 'queued' };
	const kept = { downloadId: 'kept', fileName: 'kept.mp4', status: 'queued' };
	await page.evaluate((downloads) => window.emit({ type: 'DOWNLOAD_SNAPSHOT', downloads }), [old, kept]);
	const keptRow = await page.getByText(kept.fileName).elementHandle();
	await page.evaluate(() => window.emit({ type: 'PROGRESS', downloadId: 'old', downloaded: 100, total: 200 }));
	await page.getByText('100.0 B / 200.0 B', { exact: true }).waitFor();
	assert.equal(await keptRow.evaluate((node) => node.isConnected), true);
	await page.evaluate(() => window.sockets[0].close());
	await page.waitForFunction(() => window.sockets.length === 2);
	await page.evaluate((row) => window.emit({ type: 'DOWNLOAD_SNAPSHOT', downloads: [row] }), kept);
	await page.getByText(old.fileName).waitFor({ state: 'detached' });
	await page.getByText(kept.fileName).waitFor();
	await page.evaluate(() => window.dispose());
	await page.waitForTimeout(100);
	assert.equal(await page.evaluate(() => window.sockets.length), 2);
});

test('dashboard uses a secure WebSocket when served over HTTPS', async (t) => {
	const page = await browser.newPage();
	t.after(() => page.close());
	const secureOrigin = origin.replace('http:', 'https:');
	await page.addInitScript(() => {
		window.WebSocket = class {
			constructor(url) { window.socketUrl = url; }
			close() {}
		};
	});
	await page.route((url) => url.origin === secureOrigin, async (route) => {
		const url = new URL(route.request().url());
		if (url.pathname === '/') {
			await route.fulfill({
				contentType: 'text/html',
				body: '<script type="module" src="/fixtures/dashboard.js"></script>'
			});
		} else {
			const response = await route.fetch({ url: origin + url.pathname + url.search });
			await route.fulfill({ response });
		}
	});
	await page.goto(secureOrigin);
	await page.waitForFunction(() => typeof window.socketUrl === 'string');
	assert.equal(await page.evaluate(() => window.socketUrl), secureOrigin.replace('https:', 'wss:') + '/ws');
});

test('desktop persists edits, passes the watch referrer, and cleans up late listeners', async (t) => {
	const page = await open(t, 'desktop', () => {
		window.calls = [];
		window.listeners = [];
		window.removed = [];
		window.deferListen = new URLSearchParams(location.search).has('defer');
		window.tauri = {
			invoke: async (name, args) => {
				window.calls.push([name, args]);
				if (name === 'get_settings') return { maxConcurrentDownloads: 5 };
				if (name === 'list_formats') return [
					{ id: 'm', label: 'HLS', kind: 'manifest', url: 'https://media.example/stream.m3u8' },
					{ id: 'p', label: 'MP4', kind: 'progressive', url: 'https://media.example/video.mp4' }
				];
				return [];
			},
			listen: (name) => {
				window.listeners.push(name);
				const remove = () => window.removed.push(name);
				if (window.deferListen && name === 'download-added') {
					return new Promise((resolve) => { window.finishListen = () => resolve(remove); });
				}
				return Promise.resolve(remove);
			}
		};
	});
	await page.getByRole('button', { name: 'Settings', exact: true }).click();
	await page.waitForFunction(() => window.calls.some(([name]) => name === 'get_settings'));
	await page.getByLabel('Max Concurrent Downloads').fill('9');
	await page.getByRole('button', { name: 'Save settings' }).click();
	const saved = await page.evaluate(() => window.calls.find(([name]) => name === 'update_settings')[1]);
	assert.equal(JSON.parse(saved.settings).maxConcurrentDownloads, 9);
	await page.getByRole('button', { name: 'Downloads', exact: true }).click();
	const watch = 'https://www.youtube.com/watch?v=abcdefghijk';
	for (const quality of ['MP4', 'HLS']) {
		await page.getByPlaceholder('Paste URL', { exact: false }).fill(watch);
		await page.getByRole('button', { name: 'List Formats' }).click();
		await page.getByRole('button', { name: quality, exact: true }).click();
	}
	const [progressive, manifest] = await page.evaluate(() => window.calls.filter(([name]) => name === 'start_download').map(([, args]) => args));
	assert.equal(progressive.referer, watch);
	assert.equal(progressive.directUrl, 'https://media.example/video.mp4');
	assert.equal(manifest.directUrl, null);
	await page.evaluate(() => window.dispose());
	assert.deepEqual(await page.evaluate(() => window.removed.toSorted()), await page.evaluate(() => window.listeners.toSorted()));

	await page.goto(origin + '/?defer');
	await page.waitForFunction(() => typeof window.finishListen === 'function');
	await page.evaluate(async () => {
		await window.dispose();
		window.finishListen();
	});
	await page.waitForFunction(() => window.removed.includes('download-added'));
});

test('popup retains rejected drafts, clears acknowledged ones, and updates download progress', async (t) => {
	const page = await open(t, 'popup', () => {
		window.acceptDownload = false;
		window.chrome = {
			runtime: {
				id: 'fixture',
				connect: () => ({ disconnect() {} }),
				onMessage: { addListener: (callback) => { window.emit = callback; } },
				sendMessage: ({ type }, reply) => queueMicrotask(() => reply(type === 'VELOCE_CONNECT'
					? { connected: true, downloads: {} }
					: { ok: window.acceptDownload }))
			},
			storage: {
				session: { get: (_, reply) => reply({}) },
				local: { get: (_, reply) => reply({ veloce_connected: true }) }
			}
		};
	});
	const url = page.getByLabel('URL', { exact: true });
	const fileName = page.getByLabel('Filename', { exact: true });
	await url.fill('https://example.com/video.mp4');
	await fileName.fill('test.mp4');
	await page.getByRole('button', { name: 'Download', exact: true }).click();
	await page.getByRole('alert').filter({ hasText: 'Could not send the download' }).waitFor();
	assert.equal(await url.inputValue(), 'https://example.com/video.mp4');
	assert.equal(await fileName.inputValue(), 'test.mp4');
	await page.evaluate(() => { window.acceptDownload = true; });
	await page.getByRole('button', { name: 'Download', exact: true }).click();
	await page.waitForFunction(() => document.querySelector('#url').value === '');
	assert.equal(await fileName.inputValue(), '');
	await page.evaluate(() => window.emit({ type: 'VELOCE_DOWNLOAD_UPDATE', download: {
		id: 'download', fileName: 'progress.mp4', status: 'downloading', queuedAt: 1,
		downloaded: 50, total: 100, speedBps: 10, etaSecs: 5
	} }));
	await page.getByText('progress.mp4').waitFor();
	await page.getByText('50.0 B / 100.0 B', { exact: true }).waitFor();
});
