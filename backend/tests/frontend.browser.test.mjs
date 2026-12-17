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
const youtubeContentScripts = ['media-utils.js', 'browser-downloads.js', 'sites/registry.js', 'sites/youtube.js', 'content.js'];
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

async function openYouTube(t, pathname, content, options) {
	const page = await browser.newPage(options);
	t.after(() => page.close());
	page.setDefaultTimeout(5000);
	await page.addInitScript(() => {
		const attach = Element.prototype.attachShadow;
		Element.prototype.attachShadow = function (options) {
			return attach.call(this, this.id === 'veloce-host' ? { ...options, mode: 'open' } : options);
		};
		window.requests = [];
		window.replies = [];
		window.chrome = {
			runtime: {
				id: 'fixture', getManifest: () => ({ version: 'test' }), connect: () => ({ disconnect() {} }),
				onMessage: { addListener: (listener) => { window.foreground = (active) => listener({ type: 'VELOCE_FOREGROUND_STATE', active }); } },
				sendMessage: (request, done) => {
					window.requests.push(request);
					if (request.type === 'VELOCE_AM_I_FOREGROUND') queueMicrotask(() => done({ active: true }));
					else if (request.type === 'VELOCE_NEW_DOWNLOAD') window.answerDownload = done;
					else if (request.type === 'VELOCE_YOUTUBE_TITLE') window.answerTitle = done;
					else if (['VELOCE_YOUTUBE_PLAYER_FORMATS', 'VELOCE_LIST_FORMATS'].includes(request.type)) {
						window.replies.push({ request, done });
					} else queueMicrotask(() => done?.({ ok: true }));
				}
			},
			storage: { local: { get: (_, done) => done({ veloce_connected: true }) } }
		};
		window.answerFormats = (type, url, rows) => {
			const reply = window.replies.find(({ request }) => request.type === type && request.url === url);
			if (!reply) throw Error('No request for ' + url + ' (' + type + ')');
			reply.done(type === 'VELOCE_LIST_FORMATS' ? { formats: rows } : rows);
		};
	});
	await page.route('https://www.youtube.com/**', (route) => route.fulfill({
		contentType: 'text/html',
		body: `<!doctype html><style>body { margin: 30px; } video { width: 460px; height: 250px; background: black; }
			yt-lockup-view-model { display:inline-block; margin: 8px; }
			.ytLockupViewModelContentImage { display:block; width: 260px; height: 145px; background: grey; }</style>${content}`
	}));
	await page.goto('https://www.youtube.com' + pathname);
	for (const script of youtubeContentScripts) await page.addScriptTag({ path: join(repo, 'extension/static', script) });
	return page;
}

test('YouTube watch shows quick formats alongside the full list and queues the selected resolution', async (t) => {
	const video = 'https://www.youtube.com/watch?v=abcdefghijk';
	const page = await openYouTube(t, '/watch?v=abcdefghijk&list=RDabcdefghijk',
		'<div id="movie_player"><video class="html5-main-video"></video></div>');
	const badge = page.locator('#veloce-host .badge');
	await badge.waitFor();
	await page.waitForFunction((url) => window.requests.some((msg) => msg.type === 'VELOCE_PREFETCH_BATCH' &&
		msg.urls.some((entry) => entry.url === url)), video);
	assert.equal(await badge.evaluate((el) => getComputedStyle(el).opacity), '0');
	await badge.focus();
	assert.equal(await badge.evaluate((el) => getComputedStyle(el).pointerEvents), 'auto');
	await badge.evaluate((el) => el.blur());
	await page.locator('#movie_player video').hover();
	await page.locator('#veloce-host .badge--targeted').waitFor();
	await badge.click();
	await page.waitForFunction((url) => window.requests.some((msg) =>
		msg.type === 'VELOCE_LIST_FORMATS' && msg.url === url && msg.force === true), video);
	await page.evaluate((url) => window.answerFormats('VELOCE_YOUTUBE_PLAYER_FORMATS', url, [
		{ id: '18', label: '360p MP4', title: 'The actual video title', height: 360, filesize: 1024, url: 'https://r1.googlevideo.com/videoplayback?sig=test', ext: '.mp4',
			source: 'youtube', kind: 'progressive' }
	]), video);
	await page.getByRole('button', { name: '360p MP4', exact: true }).waitFor();
	assert.equal(await page.getByRole('button', { name: '360p MP4', exact: true }).getAttribute('aria-description'), '1 KiB');
	await page.getByText('Checking more qualities…', { exact: true }).waitFor();
	await page.evaluate((url) => window.answerFormats('VELOCE_LIST_FORMATS', url, [
		{ id: 'height-2160', label: '2160p MP4', filesize: 1048576, url: url + '#veloce-height=2160', ext: '.mp4', source: 'youtube', kind: 'adaptive' },
		{ id: '18', label: 'Video — 360p mp4', url: 'https://r1.googlevideo.com/videoplayback?sig=older',
			ext: '.mp4', source: 'youtube', kind: 'progressive' }
	]), video);
	const choice = page.getByRole('button', { name: '2160p MP4', exact: true });
	await choice.waitFor();
	assert.equal(await choice.getAttribute('aria-description'), '~1 MiB');
	assert.equal(await page.getByRole('button', { name: '360p MP4', exact: true }).count(), 1);
	await choice.click();
	await page.waitForFunction(() => window.requests.some((msg) => msg.type === 'VELOCE_NEW_DOWNLOAD'));
	const request = await page.evaluate(() => window.requests.find((msg) => msg.type === 'VELOCE_NEW_DOWNLOAD').payload);
	assert.equal(request.url, video + '#veloce-height=2160');
	assert.equal(request.referer, video);
	assert.equal(request.directUrl, undefined);
	assert.equal(request.fileName, 'The actual video title.mp4');
	await page.getByText('Waiting for the coordinator to accept this download…', { exact: true }).waitFor();
	await page.evaluate(() => window.answerDownload({ error: 'The selected resolution is unavailable.' }));
	await page.locator('.menu').getByText('The selected resolution is unavailable.', { exact: true }).waitFor();
});

test('YouTube feed targets the hovered card and ignores another card’s late reply', async (t) => {
	const card = (id, key) => `<ytd-rich-item-renderer style="display:inline-block; padding:12px"><yt-lockup-view-model id="${key}">
		<a class="ytLockupMetadataViewModelTitle" href="/watch?v=${id}">${key} title</a>
		<a class="ytLockupViewModelContentImage" href="/watch?v=${id}">${key} thumbnail</a></yt-lockup-view-model>
		<div id="${key}-container-space">Card footer</div></ytd-rich-item-renderer>`;
	const page = await openYouTube(t, '/', card('abcdefghijk', 'first') + card('lmnopqrstuv', 'second'));
	const badges = page.locator('#veloce-host .badge');
	await badges.last().waitFor();
	assert.equal(await badges.count(), 2);
	assert.equal(await page.locator('.badge--targeted').count(), 0);
	await page.locator('#first-container-space').hover();
	await page.locator('.badge--targeted').waitFor();
	const firstBadge = page.locator('.badge--targeted');
	await firstBadge.hover();
	await page.waitForTimeout(250);
	await firstBadge.click();
	const menu = page.locator('.menu');
	await menu.waitFor();
	await firstBadge.evaluate((el) => el.blur());
	await page.mouse.move(1, 1);
	await menu.hover();
	await page.waitForTimeout(250);
	assert.equal(await badges.first().evaluate((el) => getComputedStyle(el).pointerEvents), 'auto');
	await page.keyboard.press('Escape');
	await page.mouse.move(1, 1);
	await page.locator('.badge--targeted').waitFor({ state: 'detached' });
	await page.locator('#second .ytLockupViewModelContentImage').hover();
	await page.locator('.badge--targeted').click();
	await page.evaluate(() => {
		window.answerFormats('VELOCE_LIST_FORMATS', 'https://www.youtube.com/watch?v=abcdefghijk', [
			{ id: 'old', label: 'First video', url: 'https://r1.googlevideo.com/videoplayback', ext: '.mp4' }
		]);
		window.answerFormats('VELOCE_LIST_FORMATS', 'https://www.youtube.com/watch?v=lmnopqrstuv', [
			{ id: 'now', label: 'Second video', url: 'https://r2.googlevideo.com/videoplayback', ext: '.mp4' }
		]);
	});
	await page.getByRole('button', { name: 'Second video', exact: true }).waitFor();
	assert.equal(await page.getByRole('button', { name: 'First video', exact: true }).count(), 0);
	await page.evaluate(() => window.foreground(false));
	await badges.first().waitFor({ state: 'detached' });
	await page.evaluate(() => window.foreground(true));
	await badges.first().waitFor();
});

test('YouTube keeps the badge in place when autoplay replaces the hovered thumbnail', async (t) => {
	const page = await openYouTube(t, '/', `<ytd-rich-item-renderer style="display:inline-block">
		<a class="ytLockupViewModelContentImage" href="/watch?v=abcdefghijk">Thumbnail</a>
		<div id="card-footer">Video title</div></ytd-rich-item-renderer>`);
	await page.locator('#card-footer').hover();
	const badge = page.locator('.badge--targeted');
	await badge.waitFor();
	const position = await badge.boundingBox();
	await page.evaluate(() => {
		const preview = document.createElement('ytd-video-preview');
		preview.innerHTML = '<video autoplay muted></video>';
		document.querySelector('.ytLockupViewModelContentImage').replaceWith(preview);
		window.dispatchEvent(new Event('resize'));
	});
	await page.locator('ytd-video-preview').hover();
	await page.waitForTimeout(250);
	assert.deepEqual(await badge.boundingBox(), position);
	await badge.click();
	await page.locator('.menu').waitFor();
});

test('YouTube replaces the stale badge overlay when the same extension version reloads', async (t) => {
	const page = await openYouTube(t, '/watch?v=abcdefghijk',
		'<div id="movie_player"><video class="html5-main-video"></video></div>');
	const overlay = await page.locator('#veloce-host').elementHandle();
	await page.locator('#veloce-host .badge').waitFor();
	await page.evaluate(() => { window.__veloceContentAlive = () => false; });
	await page.addScriptTag({ path: join(repo, 'extension/static/content.js') });
	await page.locator('#veloce-host .badge').waitFor();
	assert.equal(await page.locator('#veloce-host').count(), 1);
	assert.equal(await overlay.evaluate((host) => host.isConnected), false);
});

test('YouTube Shorts targets the desktop badge from the full reel overlay', async (t) => {
	const page = await openYouTube(t, '/shorts/abcdefghijk',
		`<ytd-shorts><div id="reel-overlay-container" style="display:flex; align-items:flex-start">
			<ytd-reel-video-renderer><div id="shorts-player"><video></video></div></ytd-reel-video-renderer>
			<div id="shorts-overlay">Reel controls</div>
		</div></ytd-shorts>`);
	const badge = page.locator('#veloce-host .badge');
	await badge.waitFor();
	assert.equal(await badge.evaluate((el) => getComputedStyle(el).pointerEvents), 'none');
	await page.locator('#shorts-overlay').hover();
	await page.locator('.badge--targeted').waitFor();
	await badge.hover();
	await page.waitForTimeout(250);
	await badge.click();
	await page.waitForFunction(() => window.requests.some((msg) => msg.type === 'VELOCE_LIST_FORMATS' &&
		msg.url === 'https://www.youtube.com/shorts/abcdefghijk'));
});

test('YouTube Shorts badge follows the current clip and stays accessible on touch', async (t) => {
	const page = await openYouTube(t, '/shorts/abcdefghijk',
		'<ytd-shorts><ytd-reel-video-renderer><div id="shorts-player"><video></video></div></ytd-reel-video-renderer></ytd-shorts>',
		{ hasTouch: true, isMobile: true, viewport: { width: 700, height: 620 } });
	const badge = page.locator('#veloce-host .badge');
	await badge.waitFor();
	assert.equal(await badge.evaluate((el) => getComputedStyle(el).pointerEvents), 'auto');
	await badge.tap();
	await page.waitForFunction(() => window.requests.some((msg) => msg.type === 'VELOCE_LIST_FORMATS' &&
		msg.url === 'https://www.youtube.com/shorts/abcdefghijk'));
	await page.evaluate(() => history.pushState({}, '', '/shorts/lmnopqrstuv'));
	await page.locator('.menu').waitFor({ state: 'detached' });
	await badge.tap();
	await page.waitForFunction(() => window.requests.some((msg) => msg.type === 'VELOCE_LIST_FORMATS' &&
		msg.url === 'https://www.youtube.com/shorts/lmnopqrstuv'));
});

test('YouTube Shorts waits for the actual title when the tab has a generic title', async (t) => {
	const video = 'https://www.youtube.com/shorts/abcdefghijk';
	const page = await openYouTube(t, '/shorts/abcdefghijk',
		'<title>YouTube</title><ytd-reel-video-renderer><div id="shorts-player"><video></video></div></ytd-reel-video-renderer>',
		{ hasTouch: true });
	await page.locator('#veloce-host .badge').tap();
	await page.evaluate((url) => window.answerFormats('VELOCE_YOUTUBE_PLAYER_FORMATS', url, [
		{ id: 'height-1920', label: '1920p MP4', height: 1920, url: url + '#veloce-height=1920',
			ext: '.mp4', source: 'youtube', kind: 'adaptive' }
	]), video);
	await page.getByRole('button', { name: '1920p MP4', exact: true }).tap();
	await page.getByText('Finding the video title…', { exact: true }).waitFor();
	assert.equal(await page.evaluate(() => window.requests.some((request) => request.type === 'VELOCE_NEW_DOWNLOAD')), false);
	await page.evaluate(() => window.answerTitle({ title: 'The Jacksons 💀☠️' }));
	await page.waitForFunction(() => window.requests.some((request) => request.type === 'VELOCE_NEW_DOWNLOAD'));
	assert.equal(await page.evaluate(() => window.requests.find((request) => request.type === 'VELOCE_NEW_DOWNLOAD').payload.fileName),
		'The Jacksons 💀☠️.mp4');
});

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
	await page.getByText('queued', { exact: true }).first().waitFor();
	await page.evaluate(() => window.emit({ type: 'DOWNLOAD_STARTED', downloadId: 'old' }));
	await page.getByText('downloading', { exact: true }).waitFor();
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
					{ id: 'p', label: 'MP4', kind: 'progressive', url: 'https://media.example/video.mp4' },
					{ id: 'height-2160', label: '2160p', kind: 'adaptive', url: 'https://www.youtube.com/watch?v=abcdefghijk#veloce-height=2160' }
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
	for (const quality of ['MP4', 'HLS', '2160p']) {
		await page.getByPlaceholder('Paste URL', { exact: false }).fill(watch);
		await page.getByRole('button', { name: 'List Formats' }).click();
		await page.getByRole('button', { name: quality, exact: true }).click();
	}
	const [progressive, manifest, adaptive] = await page.evaluate(() => window.calls.filter(([name]) => name === 'start_download').map(([, args]) => args));
	assert.equal(progressive.referer, watch);
	assert.equal(progressive.directUrl, 'https://media.example/video.mp4');
	assert.equal(manifest.directUrl, null);
	assert.equal(adaptive.url, watch + '#veloce-height=2160');
	assert.equal(adaptive.directUrl, null);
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
	await page.evaluate(() => {
		window.emit({ type: 'VELOCE_DOWNLOAD_UPDATE', download: {
			id: 'child', fileName: 'episode.mp4', status: 'queued', queuedAt: 2
		} });
		window.emit({ type: 'VELOCE_ANIKOTO_GROUPS', groups: [{
			id: 'batch', title: 'Fixture episodes', queuedAt: 2, mode: 'running', finished: true,
			episodes: Array.from({ length: 40 }, (_, index) => ({
				title: `Episode ${index + 1}`,
				outcome: index < 30 ? 'existing' : 'queued',
				jobId: index === 30 ? 'child' : undefined
			}))
		}] });
	});
	await page.getByText('Fixture episodes', { exact: true }).waitFor();
	await page.getByText('Queued', { exact: true }).waitFor();
	await page.evaluate(() => window.emit({ type: 'VELOCE_DOWNLOAD_UPDATE', download: {
		id: 'child', fileName: 'episode.mp4', status: 'downloading', queuedAt: 2,
		downloaded: 90, total: 100
	} }));
	await page.getByText('Fixture episodes', { exact: true }).locator('../..')
		.getByText('Downloading', { exact: true }).waitFor();
	await page.getByText('30 of 40 episodes saved', { exact: true }).waitFor();
	const progress = page.getByRole('progressbar', { name: 'Episodes saved' });
	assert.equal(await progress.getAttribute('aria-valuenow'), '75');
	assert.match(await progress.locator('div').getAttribute('style'), /width: 75%/);
	await page.evaluate(() => window.emit({ type: 'VELOCE_ANIKOTO_GROUPS', groups: [{
		id: 'batch', title: 'Fixture episodes', queuedAt: 2, mode: 'running', finished: true, settled: true,
		episodes: [{
			title: 'Episode 40', outcome: 'unavailable', error: 'HTTP 429: Too Many Requests',
			attempts: 10, advice: 'Wait for the provider to recover before retrying.'
		}]
	}] }));
	await page.getByText('Needs attention', { exact: true }).waitFor();
	await page.getByRole('button', { name: 'Show episodes', exact: true }).click();
	await page.getByText('HTTP 429: Too Many Requests', { exact: true }).waitFor();
	await page.getByText('10 attempts. Wait for the provider to recover before retrying.', { exact: true }).waitFor();
});
