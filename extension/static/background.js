// Route popup and tab events through the coordinator WebSocket held offscreen.
if (typeof importScripts === 'function') importScripts('media-utils.js', 'browser-downloads.js', 'anikoto-batch.js');
const chrome = globalThis.browser ?? globalThis.chrome;
const { driveDownloadSource, driveFileId, browserOwnsDownload } = globalThis.__veloceBrowserDownloads;

const WS_URL = 'ws://127.0.0.1:14921/ws';
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30000;

let ws = null;
let connected = null;
let downloadHistoryReady = false;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_BASE_MS;
let wsPingTimer = null;
const livePorts = new Set();
const connectionWaiters = new Set();
/** Tab id of the active tab in the last-focused window — only it gets badges/prefetch. */
let foregroundTabId = null;
let foregroundRefresh = null;
const savedForegroundTab = chrome.storage.session.get('veloce_foreground_tab')
	.then((state) => state.veloce_foreground_tab ?? null, () => null);

const CONTENT_SCRIPT_FILES = [
	'media-utils.js',
	'browser-downloads.js',
	'sites/registry.js',
	'sites/youtube.js',
	'sites/instagram.js',
	'sites/tiktok.js',
	'sites/twitter.js',
	'sites/omnisave.js',
	'sites/mediafire.js',
	'sites/opendrive.js',
	'sites/googledrive.js',
	'sites/anikoto.js',
	'sites/catchall.js',
	'content.js'
];
const downloads = {};
let selectedDirectory = null;
const batchRequests = new Map();
let settings = null;
const pendingFormatRequests = new Map(); // requestId -> { sendResponse, url? }
const pendingPlaylistTracks = new Map();
const NOTIF_ICON = 'icons/icon-128.png';

/**
 * Map with a hard entry cap. The service worker can stay alive across a long
 * browsing session; without a cap `formatCache` / `formatFailCache` accumulate
 * one entry per video/post ever hovered (each holding multi-KB signed CDN URLs)
 * and never shrink. FIFO-evict the oldest key on overflow. Per-entry TTL is still
 * checked on read so stale entries never surface — this only bounds footprint.
 */
class BoundedMap extends Map {
	constructor(capacity) {
		super();
		this._cap = capacity;
	}
	set(key, value) {
		if (!this.has(key) && this.size >= this._cap) {
			const oldest = this.keys().next().value;
			if (oldest !== undefined) this.delete(oldest);
		}
		return super.set(key, value);
	}
}

const FORMAT_CACHE_TTL_MS = 10 * 60 * 1000;
const FORMAT_FAIL_TTL_MS = 5 * 60 * 1000;
const PREFETCH_FAIL_TTL_MS = 45 * 1000;
const FORMAT_CACHE_MAX = 300;
const formatCache = new BoundedMap(FORMAT_CACHE_MAX); // normalized url -> { formats, ts }
const formatFailCache = new BoundedMap(FORMAT_CACHE_MAX); // normalized url -> { ts, prefetch?: boolean }
const inflightFormatUrls = new Set();
const prefetchQueue = [];
const prefetchQueued = new Set();
let prefetchRunning = 0;
const PREFETCH_LIMIT = 2;
const PREFETCH_QUEUE_MAX = 24;
const WS_PING_MS = 25000;

/** True when the offscreen document (or legacy SW socket) is linked to the coordinator. */
let useOffscreenWs = false;
let coordinatorConnectInFlight = null;

function retireLegacySocket() {
	if (!ws) return;
	try {
		ws.onclose = null;
		ws.onerror = null;
		ws.close();
	} catch { /* ignore */ }
	ws = null;
	stopWsPing();
}

/** MV3 service workers sleep — offscreen document keeps the WebSocket alive. */
async function ensureOffscreenDocument() {
	if (!chrome.offscreen?.createDocument) return false;
	try {
		if (await chrome.offscreen.hasDocument()) {
			useOffscreenWs = true;
			retireLegacySocket();
			return true;
		}
		await chrome.offscreen.createDocument({
			url: 'offscreen.html',
			reasons: ['WORKERS'],
			justification: 'Keep a stable WebSocket to the local Veloce download coordinator while the browser is open.'
		});
		useOffscreenWs = true;
		retireLegacySocket();
		return true;
	} catch (e) {
		// Document may already exist if another service-worker instance raced us.
		try {
			if (await chrome.offscreen.hasDocument()) {
				useOffscreenWs = true;
				retireLegacySocket();
				return true;
			}
		} catch { /* ignore */ }
		console.warn('[Veloce] Offscreen unavailable, falling back to service-worker socket', e);
		useOffscreenWs = false;
		return false;
	}
}

const { normalizeFormatUrl } = globalThis.__veloceMedia;

function getFormatCache(url) {
	const key = normalizeFormatUrl(url);
	const hit = formatCache.get(key);
	if (hit && Date.now() - hit.ts < FORMAT_CACHE_TTL_MS) return hit.formats;
	return null;
}

function isFormatFailed(url) {
	const key = normalizeFormatUrl(url);
	const hit = formatFailCache.get(key);
	if (!hit) return false;
	const ttl = hit.prefetch ? PREFETCH_FAIL_TTL_MS : FORMAT_FAIL_TTL_MS;
	return Date.now() - hit.ts < ttl;
}

function setFormatFail(url, prefetch = false) {
	const key = normalizeFormatUrl(url);
	if (!key) return;
	formatFailCache.set(key, { ts: Date.now(), prefetch });
}

function clearFormatFail(url) {
	formatFailCache.delete(normalizeFormatUrl(url));
}

function setFormatCache(url, formats) {
	const key = normalizeFormatUrl(url);
	if (formats?.length) {
		formatCache.set(key, { formats, ts: Date.now() });
		clearFormatFail(key);
		broadcastToExtension({ type: 'VELOCE_FORMATS_READY', url: key, formats });
	}
}

function notifyFormatFailed(url, prefetch = false) {
	setFormatFail(url, prefetch);
	broadcastToExtension({ type: 'VELOCE_FORMATS_FAILED', url: normalizeFormatUrl(url), prefetch });
}

function isForegroundTab(tabId) {
	return tabId != null && tabId === foregroundTabId;
}

function notifyTabForegroundState(tabId, active) {
	if (tabId == null) return;
	chrome.tabs.sendMessage(tabId, { type: 'VELOCE_FOREGROUND_STATE', active }).catch(() => {});
}

function refreshForegroundTab() {
	const refresh = chrome.tabs.query({ active: true, lastFocusedWindow: true })
		.then(([tab]) => tab?.id ?? null, () => null)
		.then(async (tabId) => {
			const previousId = foregroundTabId ?? await savedForegroundTab;
			if (foregroundRefresh !== refresh) return foregroundRefresh;
			foregroundRefresh = null;
			foregroundTabId = tabId;
			if (previousId !== tabId) {
				void chrome.storage.session.set({ veloce_foreground_tab: tabId }).catch(() => {});
				prefetchQueue.length = 0;
				prefetchQueued.clear();
				notifyTabForegroundState(previousId, false);
				notifyTabForegroundState(tabId, true);
			}
		});
	foregroundRefresh = refresh;
	return refresh;
}

async function prefetchForForegroundTab(tabId, callback) {
	if (foregroundRefresh) await foregroundRefresh;
	if (isForegroundTab(tabId)) {
		callback();
	}
}

async function reinjectContentOnActiveTab(onlyIfMissing = false) {
	try {
		const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
		if (!tab?.id || !tab.url || !/^https?:/i.test(tab.url)) return;
		if (onlyIfMissing) {
			const url = URL.parse(tab.url);
			if (tab.status !== 'complete' || !url || globalThis.__veloceMedia.siteId(url) !== 'youtube') return;
			const ready = await chrome.tabs.sendMessage(tab.id, { type: 'VELOCE_CONTENT_READY' }, { frameId: 0 }).catch(() => false);
			if (ready || !isForegroundTab(tab.id)) return;
		}
		await chrome.scripting.executeScript({
			target: { tabId: tab.id },
			files: CONTENT_SCRIPT_FILES
		});
		try {
			await chrome.scripting.executeScript({
				target: { tabId: tab.id },
				files: ['media-utils.js', 'inject-intercept.js'],
				world: 'MAIN'
			});
		} catch { /* MAIN hook may already be installed */ }
		await refreshForegroundTab();
	} catch (e) {
		if (onlyIfMissing) return;
		console.warn('[Veloce] Active-tab re-inject failed, reloading tab', e);
		try {
			const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
			if (tab?.id && tab.url && /^https?:/i.test(tab.url)) await chrome.tabs.reload(tab.id);
		} catch { /* ignore */ }
	}
}

function drainPrefetchQueue() {
	if (foregroundTabId == null) return;
	while (prefetchRunning < PREFETCH_LIMIT && prefetchQueue.length > 0) {
		const url = prefetchQueue.shift();
		prefetchQueued.delete(url);
		if (!url || getFormatCache(url) || inflightFormatUrls.has(url)) continue;
		prefetchRunning++;
		traceFormats('prefetch start', { url, running: prefetchRunning, queueLeft: prefetchQueue.length });
		void requestFormatsFromCoordinator(url, (data) => {
			prefetchRunning--;
			traceFormats(data.formats?.length ? 'prefetch OK' : 'prefetch FAIL', {
				url,
				count: data.formats?.length ?? 0,
				error: data.error
			});
			if (data.formats?.length) setFormatCache(url, data.formats);
			else notifyFormatFailed(url, true);
			drainPrefetchQueue();
		}, true);
	}
}

function enqueuePrefetch(url, front = false) {
	const key = normalizeFormatUrl(url);
	if (!key || getFormatCache(key) || isFormatFailed(key) || inflightFormatUrls.has(key) || prefetchQueued.has(key)) return;
	if (!front && prefetchQueue.length >= PREFETCH_QUEUE_MAX) return;
	prefetchQueued.add(key);
	if (front) prefetchQueue.unshift(key);
	else prefetchQueue.push(key);
	drainPrefetchQueue();
}

function prefetchFormats(url) {
	enqueuePrefetch(url);
}

function prefetchBatch(urls) {
	connectWs();
	if (!Array.isArray(urls) || !urls.length) return;
	for (const item of urls) {
		const url = typeof item === 'string' ? item : item?.url;
		const front = typeof item === 'object' && item?.priority;
		if (url) enqueuePrefetch(url, front);
	}
}

async function waitForInflightFormats(url, maxMs = 25000) {
	const key = normalizeFormatUrl(url);
	if (!inflightFormatUrls.has(key)) return getFormatCache(key);
	const start = Date.now();
	while (Date.now() - start < maxMs) {
		const hit = getFormatCache(key);
		if (hit?.length) return hit;
		if (!inflightFormatUrls.has(key)) break;
		await new Promise((r) => setTimeout(r, 75));
	}
	return getFormatCache(key);
}

function broadcastToExtension(msg) {
	chrome.runtime.sendMessage(msg).catch(() => {});
}

const COMPLETION_NOTIFICATION_PREFIX = 'veloce-done-';
const REPEAT_NOTIFICATION_PREFIX = 'veloce-repeat-';
const downloadRequests = new BoundedMap(40);
const anikotoTraceJobs = new BoundedMap(40);
const driveRequestUrls = new BoundedMap(200);
const driveReviewJobs = new BoundedMap(40);
const snapshotWaiters = new Set();

function traceAnikoto(step, detail) {
	console.info('[Veloce Anikoto]', new Date().toISOString(), step, detail);
}

function reportDownloadRequest(requestId, message, isError = false, id) {
	const request = downloadRequests.get(requestId);
	downloadRequests.delete(requestId);
	request?.reply?.(isError ? { error: message } : { ok: true, id });
	if (request?.tabId != null) {
		chrome.tabs.sendMessage(request.tabId, { type: 'VELOCE_DOWNLOAD_FEEDBACK', message, isError })
			.catch(() => {});
	}
}

function hasDownloadSource(download) {
	return /^https?:\/\//i.test(download?.sourceUrl ?? '');
}

function finishDriveReview(downloadId, request, error) {
	const review = driveReviewJobs.get(downloadId) || request;
	driveReviewJobs.delete(downloadId);
	if (review?.tabId == null || !review.reviewId) return;
	void chrome.tabs.sendMessage(review.tabId, { type: 'VELOCE_DRIVE_REVIEW', reviewId: review.reviewId, error })
		.catch(() => {});
}

async function askToRepeatDownload(data) {
	const request = downloadRequests.get(data.requestId);
	downloadRequests.delete(data.requestId);
	if (!request) return;
	const { reply, ...stored } = request;
	reply?.({ ok: true, confirmationRequired: true });
	if (request.tabId != null) {
		chrome.tabs.sendMessage(request.tabId, {
			type: 'VELOCE_DOWNLOAD_FEEDBACK',
			message: 'Already downloaded. Confirm in Veloce to save another copy.'
		}).catch(() => {});
	}
	const notificationId = REPEAT_NOTIFICATION_PREFIX + data.requestId;
	await chrome.storage.session.set({ veloce_repeat_download: { notificationId, fileName: data.fileName, ...stored } });
	broadcastToExtension({ type: 'VELOCE_REPEAT_DOWNLOAD', notificationId, fileName: data.fileName });
	if (chrome.notifications?.onButtonClicked) {
		await chrome.notifications.create(notificationId, {
			type: 'basic', iconUrl: NOTIF_ICON, title: 'Download another copy?',
			message: String(data.fileName ?? 'This file').slice(0, 250),
			buttons: [{ title: 'Download another copy' }, { title: 'Keep original' }]
		});
	}
}

async function answerRepeatDownload(notificationId, confirm) {
	if (!notificationId?.startsWith(REPEAT_NOTIFICATION_PREFIX)) return;
	const { veloce_repeat_download: request } = await chrome.storage.session.get('veloce_repeat_download');
	if (!request || request.notificationId !== notificationId) return;
	await chrome.storage.session.remove('veloce_repeat_download');
	broadcastToExtension({ type: 'VELOCE_REPEAT_CLEARED', notificationId });
	await chrome.notifications.clear(notificationId);
	if (confirm && Date.now() - request.payload.queuedAt < 10 * 60 * 1000) {
		await startDownload({ ...request.payload, queuedAt: Date.now(), confirmRepeat: true }, request.tabId);
	}
}

chrome.notifications?.onButtonClicked?.addListener((id, button) => {
	void answerRepeatDownload(id, button === 0).catch(console.error);
});

function notify(id, title, message) {
	if (!chrome.notifications) return;
	try {
		chrome.notifications.create(id, {
			type: 'basic',
			iconUrl: NOTIF_ICON,
			title,
			message: String(message ?? '').slice(0, 300)
		});
	} catch { /* notifications may be unavailable */ }
}

async function revealCompletedDownload(notificationId) {
	if (!notificationId.startsWith(COMPLETION_NOTIFICATION_PREFIX)) return;
	const downloadId = notificationId.slice(COMPLETION_NOTIFICATION_PREFIX.length);
	if (downloadId && await sendDownloadControl('REVEAL_FILE', downloadId)) {
		await chrome.notifications.clear(notificationId);
	}
}

chrome.notifications?.onClicked.addListener(revealCompletedDownload);

function setConnected(val) {
	if (!val) downloadHistoryReady = false;
	if (val) {
		for (const ready of connectionWaiters) ready(true);
	}
	if (connected === val) return;
	connected = val;
	chrome.storage.local.set({ veloce_connected: val });
	broadcastToExtension({ type: 'VELOCE_STATE', connected: val, downloads, selectedDirectory });
}

function upsertDownload(id, patch) {
	if (!id || removedDownloads.has(id)) return;
	const prev = downloads[id] ?? {
		id,
		fileName: 'Unknown file',
		status: 'queued',
		downloaded: 0,
		total: 0,
		speedBps: 0,
		etaSecs: 0,
		updatedAt: Date.now()
	};
	const next = { ...prev, ...patch, updatedAt: Date.now() };
	if (next.status === 'failed' || next.status === 'cancelled') next.status = 'error';
	downloads[id] = next;
	broadcastToExtension({ type: 'VELOCE_DOWNLOAD_UPDATE', download: downloads[id] });
}

const removedDownloads = new Set();

function forgetDownload(id) {
	if (!id) return;
	removedDownloads.add(id);
	if (removedDownloads.size > 500) removedDownloads.delete(removedDownloads.values().next().value);
	delete downloads[id];
	broadcastToExtension({ type: 'VELOCE_DOWNLOAD_REMOVED', downloadId: id });
}

function handleWsMessage(data) {
	const traced = anikotoTraceJobs.get(data.downloadId);
	if (traced && data.type === 'PROGRESS' && !traced.started && data.downloaded > 0) {
		traced.started = true;
		traceAnikoto('First bytes', { id: data.downloadId, bytes: data.downloaded });
	} else if (traced && ['DOWNLOAD_COMPLETED', 'DOWNLOAD_ERROR', 'DOWNLOAD_PAUSED', 'DOWNLOAD_CANCELLED', 'DOWNLOAD_REMOVED'].includes(data.type)) {
		traceAnikoto('Job status', { id: data.downloadId, status: data.type });
		anikotoTraceJobs.delete(data.downloadId);
	}
	const batchResult = batchRequests.get(data.requestId);
	if (batchResult) {
		if (data.type === 'DIRECTORY_PICKER_RESULT') {
			batchResult({ path: data.path, error: data.error });
			return;
		}
		if (data.type === 'ANIKOTO_FOLDERS_READY') {
			batchResult({ error: data.error });
			return;
		}
		if (data.type === 'DOWNLOAD_ACK') batchResult({ id: data.downloadId });
		if (data.type === 'DOWNLOAD_ERROR') {
			batchResult({ error: data.error || 'The coordinator rejected this episode.' });
			if (!data.downloadId) return;
		}
		if (data.type === 'DOWNLOAD_CONFIRM_REQUIRED') {
			batchResult(data.downloadId ? { id: data.downloadId } : 'existing');
			return;
		}
	}
	switch (data.type) {
		case 'DOWNLOAD_CONFIRM_REQUIRED':
			finishDriveReview(null, downloadRequests.get(data.requestId));
			void askToRepeatDownload(data).catch(console.error);
			break;
		case 'DOWNLOAD_SNAPSHOT':
			if (Array.isArray(data.downloads)) {
				const snapshot = {};
				for (const d of data.downloads) {
					if (!d.downloadId || removedDownloads.has(d.downloadId)) continue;
					const raw = d.status ?? 'queued';
					const status = raw === 'failed' || raw === 'cancelled' ? 'error' : raw;
					const prev = downloads[d.downloadId];
					const downloaded = d.downloaded ?? prev?.downloaded ?? 0;
					const total = d.total ?? prev?.total ?? 0;
					const driveSource = driveDownloadSource(d.sourceUrl);
					if (driveSource) driveRequestUrls.set(d.downloadId, d.sourceUrl);
					snapshot[d.downloadId] = {
						id: d.downloadId,
						fileName: d.fileName ?? prev?.fileName ?? 'Unknown file',
						sourceUrl: driveSource ?? d.sourceUrl ?? prev?.sourceUrl,
						browserManaged: Boolean(driveSource) || prev?.browserManaged === true,
						status,
						activity: status === 'queued' || status === 'downloading' ? prev?.activity : undefined,
						downloaded,
						total,
						speedBps: status === 'downloading' ? (prev?.speedBps ?? 0) : 0,
						etaSecs: status === 'downloading' ? (prev?.etaSecs ?? 0) : 0,
						failureTitle: status === 'error' ? prev?.failureTitle : undefined,
						error:
							status === 'error'
								? d.error || prev?.error || 'The download stopped before it finished.'
								: undefined,
						isPlaylist: d.isPlaylist === true,
						playlistCurrent: d.playlistCurrent,
						playlistTotal: d.playlistTotal,
						queuedAt: d.queuedAt ?? prev?.queuedAt ?? 0
					};
				}
				for (const id of Object.keys(downloads)) delete downloads[id];
				Object.assign(downloads, snapshot);
				downloadHistoryReady = true;
				for (const ready of snapshotWaiters) ready();
				broadcastToExtension({ type: 'VELOCE_STATE', connected, downloads, selectedDirectory });
				anikotoBatch.wake();
			}
			break;
		case 'DOWNLOAD_ACK': {
			const prev = downloads[data.downloadId];
			const review = downloadRequests.get(data.requestId);
			if (review?.reviewId && data.downloadId) {
				if (data.alreadyActive || data.status === 'completed') finishDriveReview(data.downloadId, review);
				else driveReviewJobs.set(data.downloadId, { tabId: review.tabId, reviewId: review.reviewId });
			}
			const driveSource = driveDownloadSource(data.sourceUrl);
			if (driveSource) driveRequestUrls.set(data.downloadId, data.sourceUrl);
			const status = data.status ?? 'queued';
			if (review?.debug) {
				traceAnikoto('Coordinator accepted', { id: data.downloadId, status, alreadyActive: data.alreadyActive === true });
				if (data.downloadId && status !== 'completed') anikotoTraceJobs.set(data.downloadId, { started: false });
			}
			const activity = data.activity ?? (status === 'queued' ? (
				prev?.status === 'paused' ? 'resuming' : prev?.status === 'error' ? 'retrying' : prev?.activity
			) : undefined);
			if (!data.alreadyActive || !prev) {
				upsertDownload(data.downloadId, {
					fileName: data.fileName,
					...(data.sourceUrl ? { sourceUrl: driveSource ?? data.sourceUrl } : {}),
					browserManaged: Boolean(driveSource) || prev?.browserManaged === true,
					status,
					activity,
					queuedAt: data.queuedAt ?? prev?.queuedAt ?? Date.now(),
					error: undefined,
					speedBps: 0,
					etaSecs: 0
				});
			}
			const name = data.fileName || 'download';
			const message = data.alreadyActive ? `Already ${(prev?.status ?? status) === 'queued' ? 'queued' : 'in progress'}: ${name}`
				: activity === 'resuming' ? `Resuming ${name}…`
				: activity === 'retrying' ? `Retrying ${name}…`
				: status === 'completed' ? `Already downloaded: ${name}` : `Queued ${name}`;
			if (data.requestId) reportDownloadRequest(data.requestId, message, false, data.downloadId);
			break;
		}
		case 'DOWNLOAD_STARTED':
			upsertDownload(data.downloadId, { status: 'downloading' });
			break;
		case 'DOWNLOAD_ACTIVITY':
			upsertDownload(data.downloadId, {
				activity: data.activity,
				speedBps: 0,
				etaSecs: 0
			});
			break;
		case 'PROGRESS':
			if (data.speedBps > 0) finishDriveReview(data.downloadId);
			upsertDownload(data.downloadId, {
				status: 'downloading',
				activity: data.speedBps > 0 ? undefined : downloads[data.downloadId]?.activity,
				downloaded: data.downloaded ?? 0,
				total: data.total ?? 0,
				speedBps: data.speedBps ?? 0,
				error: undefined,
				etaSecs: data.etaSecs ?? 0
			});
			break;
		case 'DOWNLOAD_COMPLETED': {
			finishDriveReview(data.downloadId);
			const prev = downloads[data.downloadId];
			const tot = Math.max(
				data.total ?? 0,
				data.downloaded ?? 0,
				prev?.total ?? 0,
				prev?.downloaded ?? 0
			);
			const name = prev?.fileName ?? 'Download';
			upsertDownload(data.downloadId, {
				status: data.status ?? 'completed',
				activity: undefined,
				downloaded: tot,
				total: tot,
				speedBps: 0,
				etaSecs: 0,
				error: undefined
			});
			notify(COMPLETION_NOTIFICATION_PREFIX + data.downloadId, 'Download complete', name);
			void anikotoBatch.downloadChanged(data.downloadId);
			break;
		}
		case 'DOWNLOAD_PAUSED':
			upsertDownload(data.downloadId, { status: 'paused', activity: undefined, speedBps: 0, etaSecs: 0, error: undefined });
			break;
		case 'DOWNLOAD_CANCELLED': {
			const name = downloads[data.downloadId]?.fileName ?? 'Download';
			broadcastToExtension({ type: 'VELOCE_DOWNLOAD_CANCELLED', fileName: name });
			forgetDownload(data.downloadId);
			break;
		}
		case 'DOWNLOAD_REMOVED':
			forgetDownload(data.downloadId);
			break;
		case 'DOWNLOAD_ERROR': {
			const prev = downloads[data.downloadId];
			const request = downloadRequests.get(data.requestId);
			const name = prev?.fileName ?? request?.payload.fileName ?? 'Download';
			const title = prev?.status === 'error' && prev.failureTitle ? prev.failureTitle
				: prev?.activity === 'resuming' ? 'Could not resume'
				: prev?.activity === 'retrying' || prev?.activity === 'refreshingLink' ? 'Retry failed'
				: 'Download failed';
			const engineError = data.error || 'The download stopped before it finished.';
			const driveNeedsBrowser = engineError.startsWith('Google Drive did not return the file.');
			const error = driveNeedsBrowser
				? 'Drive returned a confirmation page instead of the video. Choose Continue in browser to use your signed-in session.'
				: engineError;
			finishDriveReview(data.downloadId, request, error);
			const sourceHint = hasDownloadSource(prev) && !prev.isPlaylist
				? prev.browserManaged
					? ' Open Source page and choose the browser if Drive requires your signed-in session.'
					: ' Open Source page in Veloce and select the same download again.'
				: '';
			upsertDownload(data.downloadId, {
				status: 'error',
				activity: undefined,
				failureTitle: title,
				error,
				speedBps: 0,
				etaSecs: 0
			});
			if (data.requestId) reportDownloadRequest(data.requestId, error, true);
			if (!driveNeedsBrowser) {
				const report = () => notify(`veloce-err-${data.downloadId ?? Date.now()}`, `${title}: ${name}`, error + sourceHint);
				if (data.downloadId) void anikotoBatch.downloadChanged(data.downloadId, error)
					.then((batchOwnsJob) => { if (!batchOwnsJob) report(); }, report);
				else report();
			}
			break;
		}
		case 'FILE_ACTION_ERROR': {
			const error = data.error || 'Could not open the saved file.';
			broadcastToExtension({ type: 'VELOCE_FILE_ACTION_ERROR', error });
			notify('veloce-file-action-error', 'Could not show file', error);
			break;
		}
		case 'SETTINGS':
			settings = data.settings ?? null;
			broadcastToExtension({ type: 'VELOCE_SETTINGS', settings });
			break;
		case 'PLAYLIST_QUEUED':
			notify('veloce-pl-' + Date.now(), 'Playlist queued', `"${data.title || 'Playlist'}" — ${data.total} tracks, one job (see Settings for format).`);
			if (data.playlistId) {
				upsertDownload(data.playlistId, {
					fileName: `${data.title || 'Playlist'} (0/${data.total} tracks)`,
					status: 'queued',
					queuedAt: data.queuedAt ?? Date.now(),
					playlistCurrent: 0,
					playlistTotal: data.total,
					isPlaylist: true
				});
			}
			break;
		case 'PLAYLIST_UPDATE':
			if (data.playlistId) {
				upsertDownload(data.playlistId, {
					fileName: data.fileName || 'Playlist',
					status: data.status || 'downloading',
					downloaded: data.downloaded ?? 0,
					total: data.totalBytes ?? 0,
					speedBps: data.speedBps ?? 0,
					etaSecs: data.etaSecs ?? 0,
					isPlaylist: true,
					playlistCurrent: data.current,
					playlistTotal: data.total,
					error: data.error
				});
			}
			break;
		case 'PLAYLIST_REMOVED':
			if (data.playlistId) {
				forgetDownload(data.playlistId);
			}
			break;
		case 'PLAYLIST_FINISHED':
			if (data.playlistId) {
				const msg = `"${data.title || 'Playlist'}" done — ${data.completed ?? 0} saved, ${data.failed ?? 0} skipped`;
				notify(COMPLETION_NOTIFICATION_PREFIX + data.playlistId, 'Playlist finished', msg);
				upsertDownload(data.playlistId, {
					fileName: data.title || 'Playlist',
					status: 'completed',
					playlistCurrent: data.total,
					playlistTotal: data.total,
					speedBps: 0,
					etaSecs: 0,
					isPlaylist: true,
					error: undefined
				});
			}
			break;
		case 'PLAYLIST_TRACKS':
			pendingPlaylistTracks.get(data.requestId)?.(data.tracks);
			break;
		case 'DIRECTORY_SELECTED':
			selectedDirectory = data.payload?.path ?? null;
			if (selectedDirectory) chrome.storage.local.set({ veloce_base_dir: selectedDirectory });
			broadcastToExtension({ type: 'VELOCE_DIRECTORY', path: selectedDirectory });
			break;
		case 'DIRECTORY_PICKER_UNAVAILABLE':
			broadcastToExtension({ type: 'VELOCE_PICKER_ERROR', error: data.error });
			break;
		case 'FORMATS_LIST':
		case 'FORMATS_ERROR': {
			const pending = pendingFormatRequests.get(data.requestId);
			traceFormats(data.type === 'FORMATS_LIST' ? 'WS response OK' : 'WS response ERROR', {
				requestId: data.requestId,
				url: pending?.url,
				prefetch: pending?.prefetch === true,
				count: data.formats?.length ?? 0,
				error: data.error,
				hasPending: !!pending
			});
			if (pending) {
				pendingFormatRequests.delete(data.requestId);
				if (pending.url) inflightFormatUrls.delete(pending.url);
				if (data.type === 'FORMATS_LIST' && pending.url && data.formats?.length) {
					setFormatCache(pending.url, data.formats);
				} else if (pending.url && (data.type === 'FORMATS_ERROR' || !data.formats?.length)) {
					setFormatFail(pending.url, pending.prefetch === true);
				}
				pending.sendResponse(data);
			}
			break;
		}
	}
}

function hasLiveClients() {
	return livePorts.size > 0;
}

function handleOffscreenWsRelay(msg) {
	if (msg.type === 'VELOCE_WS_OPEN') {
		reconnectDelay = RECONNECT_BASE_MS;
		setConnected(true);
	} else if (msg.type === 'VELOCE_WS_CLOSE') {
		setConnected(false);
	} else if (msg.type === 'VELOCE_WS_MSG' && msg.data) {
		try {
			handleWsMessage(JSON.parse(msg.data));
		} catch (e) {
			console.error('[Veloce] Bad WS message', e);
		}
	}
}

function isCoordinatorLinked() {
	if (useOffscreenWs) return connected;
	return ws?.readyState === WebSocket.OPEN;
}

async function isCoordinatorLinkedAsync() {
	if (!useOffscreenWs) return ws?.readyState === WebSocket.OPEN;
	try {
		const r = await chrome.runtime.sendMessage({ type: 'VELOCE_WS_STATUS' });
		return r?.ready === true;
	} catch {
		return false;
	}
}

function stopWsPing() {
	if (wsPingTimer) {
		clearInterval(wsPingTimer);
		wsPingTimer = null;
	}
}

function startWsPing() {
	if (useOffscreenWs) return;
	stopWsPing();
	wsPingTimer = setInterval(() => {
		if (ws?.readyState === WebSocket.OPEN) {
			wsSend({ type: 'PING' });
		}
	}, WS_PING_MS);
}

function scheduleWsReconnect() {
	if (useOffscreenWs) return;
	clearTimeout(reconnectTimer);
	const delay = hasLiveClients() ? 400 : reconnectDelay;
	reconnectTimer = setTimeout(() => {
		connectWsLegacy();
		if (!hasLiveClients()) {
			reconnectDelay = Math.min(Math.round(reconnectDelay * 1.5), RECONNECT_MAX_MS);
		}
	}, delay);
}

function connectWsLegacy() {
	if (useOffscreenWs) return;
	if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return;
	if (ws?.readyState === WebSocket.CLOSING) return;

	ws = new WebSocket(WS_URL);

	ws.onopen = () => {
		reconnectDelay = RECONNECT_BASE_MS;
		setConnected(true);
		startWsPing();
	};

	ws.onmessage = (event) => {
		try {
			handleWsMessage(JSON.parse(event.data));
		} catch (e) {
			console.error('[Veloce] Bad WS message', e);
		}
	};

	ws.onclose = () => {
		ws = null;
		stopWsPing();
		setConnected(false);
		scheduleWsReconnect();
	};

	ws.onerror = () => ws?.close();
}

async function connectCoordinator() {
	if (coordinatorConnectInFlight) return coordinatorConnectInFlight;
	coordinatorConnectInFlight = (async () => {
		const offscreen = await ensureOffscreenDocument();
		if (offscreen) {
			try {
				const status = await chrome.runtime.sendMessage({ type: 'VELOCE_WS_STATUS' });
				if (!status?.ready) {
					const ensured = await chrome.runtime.sendMessage({ type: 'VELOCE_WS_ENSURE' });
					if (ensured?.ready) setConnected(true);
					else if (connected === null) setConnected(false);
				} else setConnected(true);
			} catch { /* offscreen still starting */ }
			return;
		}
		connectWsLegacy();
	})().finally(() => {
		coordinatorConnectInFlight = null;
	});
	return coordinatorConnectInFlight;
}

function connectWs() {
	void connectCoordinator();
}

function ensureConnected(maxWaitMs = 3000) {
	return new Promise((resolve) => {
		const finish = (ready) => {
			connectionWaiters.delete(finish);
			clearTimeout(deadline);
			resolve(ready);
		};
		const deadline = setTimeout(() => finish(false), maxWaitMs);
		connectionWaiters.add(finish);
		void connectCoordinator().then(async () => {
			if (connectionWaiters.has(finish) && await isCoordinatorLinkedAsync()) finish(true);
		}, () => finish(false));
	});
}

async function wsSendAsync(obj) {
	if (useOffscreenWs) {
		try {
			const r = await chrome.runtime.sendMessage({ type: 'VELOCE_WS_SEND', payload: obj });
			if (!r?.ok) {
				interceptLog('wsSend failed — socket not ready', { type: obj.type, ready: r?.ready });
				if (!r?.ready) setConnected(false);
				void connectCoordinator();
				return false;
			}
			return true;
		} catch (e) {
			interceptLog('wsSend error', { type: obj.type, error: e?.message || String(e) });
			setConnected(false);
			void connectCoordinator();
			return false;
		}
	}
	if (ws && ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify(obj));
		return true;
	}
	return false;
}

/** @deprecated use wsSendAsync */
function wsSend(obj) {
	if (useOffscreenWs) {
		if (!connected) return false;
		try {
			chrome.runtime.sendMessage({ type: 'VELOCE_WS_SEND', payload: obj });
			return true;
		} catch {
			return false;
		}
	}
	if (ws && ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify(obj));
		return true;
	}
	return false;
}

/** Attach tab page URL as referer — required for signed CDN links (403 without it). */
async function enrichDownloadPayload(payload, tabId) {
	const out = { ...payload };
	let pageUrl = out.pageUrl || out.referer;

	if (!pageUrl && tabId != null && tabId >= 0) {
		try {
			const tab = await chrome.tabs.get(tabId);
			if (tab?.url && /^https?:/i.test(tab.url)) {
				pageUrl = tab.url.split('#')[0];
			}
		} catch { /* ignore */ }
	}
	if (!pageUrl) {
		try {
			const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
			if (tab?.url && /^https?:/i.test(tab.url)) {
				pageUrl = tab.url.split('#')[0];
			}
		} catch { /* ignore */ }
	}

	if (pageUrl) {
		out.pageUrl = pageUrl;
		out.referer = out.referer || pageUrl;
	}

	// Prefer in-memory directory from SETTINGS / DIRECTORY_SELECTED — avoids a
	// chrome.storage round-trip on every badge click before NEW_DOWNLOAD.
	if (!out.baseDirectory) {
		out.baseDirectory = selectedDirectory
			|| settings?.baseDirectory
			|| settings?.base_dir
			|| undefined;
	}
	if (!out.threads && settings?.defaultThreads) {
		out.threads = settings.defaultThreads;
	}

	if (out.directUrl && BROWSER_ONLY_URL.test(out.directUrl)) {
		delete out.directUrl;
	}
	if (out.url && BROWSER_ONLY_URL.test(out.url) && out.pageUrl) {
		out.url = out.pageUrl;
	}

	const mediaUrl = out.directUrl || out.url;
	if (out.formatKind === 'manifest' || isManifestMediaUrl(mediaUrl)) {
		delete out.directUrl;
		return out;
	}
	if (!out.playlist && mediaUrl && out.url === mediaUrl && out.pageUrl) {
		out.url = out.pageUrl;
	}
	// Do not promote page URLs (Instagram/YouTube watch) into directUrl — that
	// sends HTML to core_engine and fails size discovery.
	const looksLikePage =
		!!mediaUrl &&
		/(?:youtube\.com\/watch|youtu\.be\/|instagram\.com\/(?:p|reel|reels|tv|stories)\/)/i.test(
			mediaUrl
		);
	if (!out.playlist && out.directUrl == null && mediaUrl && out.url !== mediaUrl && !looksLikePage) {
		out.directUrl = mediaUrl;
	}

	return out;
}

function refreshDownloadHistory() {
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(deadline);
			snapshotWaiters.delete(finish);
			resolve();
		};
		const deadline = setTimeout(finish, 1200);
		snapshotWaiters.add(finish);
		void wsSendAsync({ type: 'GET_DOWNLOAD_SNAPSHOT' }).then((sent) => {
			if (!sent) finish();
		}, finish);
	});
}

async function startDownload(payload, tabId, { reply, debug = false } = {}) {
	payload = { ...payload, queuedAt: payload?.queuedAt ?? Date.now() };
	interceptLog('step 6: queue download requested', {
		fileName: payload?.fileName,
		url: payload?.url,
		directUrl: payload?.directUrl
	});
	const { reviewId, ...request } = payload;
	const enriched = await enrichDownloadPayload(request, tabId);
	const browserUrl = enriched.directUrl || enriched.url;
	const driveId = driveDownloadSource(browserUrl) && driveFileId(browserUrl);

	let linked = await ensureConnected(6000);
	if (!linked) {
		interceptLog('step 6b: FAILED — coordinator offline (run: veloce start)');
		console.error('[Veloce] Cannot download — coordinator offline. Start backend: veloce start');
		notify('veloce-offline', 'Veloce offline', 'Start the backend: veloce start');
		return false;
	}
	if (driveId) {
		await refreshDownloadHistory();
		const sameFile = Object.values(downloads).filter((item) =>
			driveFileId(item.sourceUrl) === driveId &&
			/^(?:queued|downloading|paused|error)$/.test(item.status) && driveRequestUrls.has(item.id)
		);
		const existing = sameFile.find((item) => item.status === 'downloading' || item.status === 'queued') ??
			sameFile.reduce((best, item) => !best || item.downloaded > best.downloaded ? item : best, null);
		enriched.url = existing ? driveRequestUrls.get(existing.id) : payload.url;
		if (existing) enriched.fileName = existing.fileName;
	}

	const requestId = crypto.randomUUID();
	if (!enriched.playlist) downloadRequests.set(requestId, { payload: enriched, tabId, reviewId: driveId ? reviewId : undefined, reply, debug });
	if (debug) traceAnikoto('Sending to coordinator', { requestId, source: new URL(browserUrl).hostname });
	const message = { type: 'NEW_DOWNLOAD', requestId, payload: enriched };
	let sent = await wsSendAsync(message);
	if (!sent) {
		interceptLog('step 6c: retrying WS connection…');
		linked = await ensureConnected(4000);
		sent = linked && await wsSendAsync(message);
	}
	if (!sent) {
		downloadRequests.delete(requestId);
		interceptLog('step 6b: FAILED — could not reach coordinator WebSocket');
		console.error('[Veloce] WS send failed — reload extension and ensure Veloce is running on port 14921');
		notify('veloce-ws-fail', 'Veloce connection failed', 'Reload the extension and check backend on port 14921');
		return false;
	}
	interceptLog('step 7: sent to coordinator OK', { url: enriched.url, directUrl: enriched.directUrl, fileName: enriched.fileName });
	return true;
}

async function requestFormatsFromCoordinator(url, sendResponse, prefetch = false, force = false) {
	const key = normalizeFormatUrl(url);
	traceFormats('coordinator request start', { url: key, prefetch, force });
	const ok = await ensureConnected(2500);
	if (!ok) {
		traceFormats('coordinator OFFLINE', { url: key });
		sendResponse({ type: 'FORMATS_ERROR', error: 'Local Coordinator offline' });
		return;
	}

	const requestId = crypto.randomUUID();
	inflightFormatUrls.add(key);
	pendingFormatRequests.set(requestId, { sendResponse, url: key, prefetch });
	traceFormats('WS LIST_FORMATS send', { requestId, url: key, force, prefetch });
	const sent = await wsSendAsync({
		type: 'LIST_FORMATS',
		requestId,
		payload: { url: key, force: force === true }
	});
	if (!sent) {
		traceFormats('WS send FAILED', { requestId, url: key });
		inflightFormatUrls.delete(key);
		pendingFormatRequests.delete(requestId);
		sendResponse({ type: 'FORMATS_ERROR', error: 'Local Coordinator offline' });
		return;
	}
	const timeoutMs = prefetch ? 22000 : 55000;
	setTimeout(() => {
		if (pendingFormatRequests.has(requestId)) {
			traceFormats('WS format timeout', { requestId, url: key, prefetch, timeoutMs });
			inflightFormatUrls.delete(key);
			pendingFormatRequests.delete(requestId);
			sendResponse({ type: 'FORMATS_ERROR', error: 'Format list timed out' });
		}
	}, timeoutMs);
}

const publicInstagramRequests = new Map();

function resolvePublicInstagramFormat(key) {
	const pending = publicInstagramRequests.get(key);
	if (pending) return pending;
	const request = publicInstagramFormat(key).then((format) => {
		if (format) setFormatCache(key, [format]);
		return format;
	}).finally(() => publicInstagramRequests.delete(key));
	publicInstagramRequests.set(key, request);
	return request;
}

async function publicInstagramFormat(key) {
	const page = URL.parse(key);
	if (page?.protocol !== 'https:' || !globalThis.__veloceMedia.hostIs(page.hostname, 'instagram.com')) return null;
	const code = /^\/(?:p|reel|tv)\/([\w-]+)$/.exec(page.pathname)?.[1];
	if (!code) return null;
	try {
		const response = await fetch(`https://www.instagram.com${page.pathname}/embed/`, {
			credentials: 'omit', signal: AbortSignal.timeout(10000), redirect: 'error'
		});
		if (!response.ok || !response.body) return null;
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let html = '';
		let encoded;
		try {
			while (html.length < 512_000) {
				const { value, done } = await reader.read();
				if (done) break;
				html += decoder.decode(value, { stream: true });
				const offset = html.indexOf('"contextJSON"');
				if (offset < 0) continue;
				encoded = /^"contextJSON"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(html.slice(offset))?.[1];
				if (encoded) break;
			}
		} finally {
			void reader.cancel().catch(() => {});
		}
		if (!encoded) return null;
		const { context, gql_data: data } = JSON.parse(JSON.parse(encoded));
		const media = data?.shortcode_media;
		if (context?.shortcode !== code || context?.copyright_blocked !== false || media?.shortcode !== code ||
			media?.__typename !== 'GraphVideo') return null;
		const url = URL.parse(media.video_url);
		if (url?.protocol !== 'https:' || !['cdninstagram.com', 'fbcdn.net'].some((domain) => globalThis.__veloceMedia.hostIs(url.hostname, domain))) return null;
		const format = globalThis.__veloceMedia.mediaFormat(url.href, 'video/mp4');
		return format?.kind === 'direct' ? { ...format, source: 'instagram', kind: 'progressive' } : null;
	} catch {
		return null;
	}
}

async function listFormats(url, sendResponse, sender, force = false) {
	const key = normalizeFormatUrl(url);
	traceFormats('listFormats start', {
		url: key,
		force,
		tabId: sender?.tab?.id,
		failCached: isFormatFailed(key)
	});
	if (force) clearFormatFail(key);

	let cached = getFormatCache(key);
	// Badge click (force): do not wait on a stuck prefetch — start a fresh coordinator request.
	if (!force && !cached?.length) {
		traceFormats('waiting inflight prefetch', { url: key });
		cached = await waitForInflightFormats(key);
	}
	if (cached?.length) {
		traceFormats('cache HIT', { url: key, count: cached.length });
		sendResponse({ type: 'FORMATS_LIST', formats: cached, cached: true });
		return;
	}

	const page = URL.parse(key);
	if (force && page && globalThis.__veloceMedia.siteId(page) === 'youtube' && inflightFormatUrls.has(key)) {
		const prefetched = await waitForInflightFormats(key, 22000);
		if (prefetched?.length) {
			sendResponse({ type: 'FORMATS_LIST', formats: prefetched, cached: true });
			return;
		}
		clearFormatFail(key);
	}
	if (force && page && globalThis.__veloceMedia.siteId(page) === 'instagram') {
		const format = await resolvePublicInstagramFormat(key);
		if (format) {
			sendResponse({ type: 'FORMATS_LIST', formats: [format] });
			return;
		}
	}

	// User click — jump the queue; never block on a prefetch-only fail.
	if (!force) {
		traceFormats('enqueue prefetch (non-force path)', { url: key });
		enqueuePrefetch(key, true);
		await waitForInflightFormats(key);
		cached = getFormatCache(key);
		if (cached?.length) {
			traceFormats('prefetch cache HIT after wait', { url: key, count: cached.length });
			sendResponse({ type: 'FORMATS_LIST', formats: cached, cached: true });
			return;
		}
	}

	traceFormats('delegating to coordinator', { url: key, force });
	await requestFormatsFromCoordinator(key, sendResponse, false, force);
}

function interceptLog(step, detail) {
	// Debug logging moved to Rust backend
}

function traceFormats(step, detail) {
	// Debug logging moved to Rust backend
}

const BROWSER_ONLY_URL = /^(blob:|data:|mediastream:)/i;

const INTERCEPT_MEDIA_EXT = /\.(mp4|mkv|webm|avi|mov|m4v|mp3|wav|flac|ogg|m4a|zip|rar|7z|tar|gz|bz2|pdf|png|jpe?g|gif|webp|svg|iso)(\?|#|$)/i;

/** True when the browser started a download of an actual file, not a redirect/API hop. */
function isInterceptableMediaUrl(url) {
	try {
		const u = new URL(url);
		if (!/^https?:$/i.test(u.protocol)) return false;
		return INTERCEPT_MEDIA_EXT.test(u.pathname);
	} catch {
		return false;
	}
}

/** App-store redirects, API endpoints, etc. — not the video the user wanted. */
function isInterceptTrapUrl(url) {
	try {
		const u = new URL(url);
		const path = u.pathname.toLowerCase();
		if (/\/redirect|\/pkg\/|\/api\/|\/graphql|\/download\?/i.test(path)) return true;
		if (/redirect|download/i.test(u.searchParams.get('a') || '')) return true;
		if (isInterceptableMediaUrl(url)) return false;
		return !INTERCEPT_MEDIA_EXT.test(u.pathname);
	} catch {
		return false;
	}
}

/** Pick the URL we ask the coordinator to list formats for. */
function resolveInterceptListUrl(pageUrl, interceptUrl) {
	try {
		const page = new URL(pageUrl);
		const file = new URL(interceptUrl);
		if (/(^|\.)mediafire\.com$/i.test(page.hostname) &&
			/^download\d+\.mediafire\.com$/i.test(file.hostname) &&
			/^\/file\//i.test(page.pathname) &&
			page.pathname.split('/')[2] === file.pathname.split('/').filter(Boolean).at(-2)) {
			return pageUrl;
		}
	} catch { /* fall through */ }
	if (interceptUrl && isInterceptableMediaUrl(interceptUrl) && !isInterceptTrapUrl(interceptUrl)) {
		return interceptUrl;
	}
	if (pageUrl && /^https?:/i.test(pageUrl)) return pageUrl;
	return interceptUrl || pageUrl || '';
}

async function resolveInterceptTabId(tabId) {
	if (tabId != null && tabId >= 0) return tabId;
	try {
		const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
		if (tab?.id != null && tab.id >= 0) return tab.id;
	} catch { /* ignore */ }
	return tabId;
}

function formatsFromInterceptUrl(url, fileName) {
	if (!url || !/^https?:/i.test(url)) return null;
	const name = String(fileName || 'download').split(/[\\/]/).at(-1);
	const dot = name.lastIndexOf('.');
	const ext = dot > 0 ? name.slice(dot) : '';
	const label = dot > 0 ? name.slice(0, dot).replace(/_/g, ' ') : name;
	return [{ id: 'intercept', label, url, ext, fileName: name, kind: 'direct' }];
}

async function openInterceptFormatMenu(tabId, payload) {
	if (browserOwnsDownload(payload.interceptUrl || payload.url)) return false;
	const resolvedTabId = await resolveInterceptTabId(tabId);
	if (resolvedTabId == null || resolvedTabId < 0) {
		interceptLog('step C2: FAILED — no tab id for format menu', payload);
		return false;
	}
	try {
		const preloadedFormats = payload.preloadedFormats ||
			formatsFromInterceptUrl(payload.interceptUrl || payload.url, payload.fileName);
		await chrome.tabs.sendMessage(resolvedTabId, {
			type: 'VELOCE_INTERCEPT_OPEN_MENU',
			...payload,
			preloadedFormats: preloadedFormats || undefined
		});
		interceptLog('step C1: format menu opened in tab', { tabId: resolvedTabId, listUrl: payload.listUrl });
		return true;
	} catch (e) {
		interceptLog('step C2: format menu message failed — refresh the page', {
			tabId: resolvedTabId,
			error: e?.message || String(e),
			listUrl: payload.listUrl
		});
		notify(
			`veloce-intercept-err-${Date.now()}`,
			'Veloce intercept',
			'Could not open format picker on this tab. Refresh the page and try again.'
		);
		return false;
	}
}

function extFromMime(mime) {
	const m = (mime || '').toLowerCase().split(';')[0].trim();
	const map = {
		'image/png': '.png',
		'image/jpeg': '.jpg',
		'image/jpg': '.jpg',
		'image/webp': '.webp',
		'image/gif': '.gif',
		'image/svg+xml': '.svg',
		'application/pdf': '.pdf'
	};
	return map[m] || '.bin';
}

/** Parse a data: URL in the service worker (no tab required). */
function parseDataUrl(url) {
	try {
		const m = url.match(/^data:([^;,]*)(;base64)?,([\s\S]*)$/i);
		if (!m) return null;
		const mime = m[1] || 'application/octet-stream';
		const payload = m[3];
		const base64 = m[2] ? payload.replace(/\s/g, '') : btoa(decodeURIComponent(payload));
		return { base64, mime, size: Math.ceil(base64.length * 0.75) };
	} catch {
		return null;
	}
}

/** Fetch blob bytes from the page context (MAIN world can read page blob URLs). */
async function materializeBlobUrl(tabId, blobUrl) {
	const resolvedTabId = await resolveInterceptTabId(tabId);
	if (resolvedTabId == null || resolvedTabId < 0) return null;

	const fetchInPage = async (u) => {
		const res = await fetch(u);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const blob = await res.blob();
		const buf = await blob.arrayBuffer();
		const bytes = new Uint8Array(buf);
		let binary = '';
		const chunk = 8192;
		for (let i = 0; i < bytes.length; i += chunk) {
			binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
		}
		return {
			base64: btoa(binary),
			mime: blob.type || 'application/octet-stream',
			size: bytes.length
		};
	};

	try {
		const results = await chrome.scripting.executeScript({
			target: { tabId: resolvedTabId },
			world: 'MAIN',
			func: fetchInPage,
			args: [blobUrl]
		});
		if (results?.[0]?.result?.base64) return results[0].result;
	} catch (e) {
		console.warn('[Veloce] MAIN-world blob fetch failed, trying content script', e);
	}

	const response = await chrome.tabs.sendMessage(resolvedTabId, { type: 'VELOCE_FETCH_BLOB', url: blobUrl })
		.catch(() => null);
	return response?.ok ? response : null;
}

async function startBlobDownload({ base64, mime, fileName, baseDirectory, sourceUrl, pageUrl }) {
	const queuedAt = Date.now();
	const ok = await ensureConnected();
	if (!ok) {
		console.error('[Veloce] Cannot save blob — coordinator offline');
		return false;
	}
	let name = fileName || 'download';
	if (!/\.\w{2,5}$/.test(name) && mime) {
		name = name.replace(/\.\w+$/, '') + extFromMime(mime);
	}
	return wsSendAsync({
		type: 'SAVE_BLOB',
		payload: {
			base64,
			mime,
			fileName: name,
			baseDirectory,
			sourceUrl: /^data:/i.test(sourceUrl || '') ? 'blob:browser' : (sourceUrl || pageUrl || 'blob:browser'),
			pageUrl,
			queuedAt
		}
	});
}

// Relay from the persistent offscreen WebSocket holder.
chrome.runtime.onMessage.addListener((msg, sender) => {
	if (!msg?.type?.startsWith('VELOCE_WS_')) return;
	if (!sender?.url?.includes('offscreen.html')) return;
	handleOffscreenWsRelay(msg);
});

async function sendDownloadControl(action, downloadId) {
	const command = { type: action, downloadId };
	if (await ensureConnected() && await wsSendAsync(command)) return true;
	return await ensureConnected(3000) && await wsSendAsync(command);
}

async function readAnikotoPlayerSources(tabId, frameUrl, debug = false, backgroundEpisode = false) {
	const embed = URL.parse(frameUrl || '');
	if (embed?.protocol !== 'https:' || embed.hostname !== 'megaplay.buzz' || !embed.pathname.startsWith('/stream/')) return {};
	const probe = () => chrome.scripting.executeScript({
		target: { tabId, allFrames: true },
		world: 'MAIN',
		args: [embed.origin, embed.pathname, embed.search],
		func: async (origin, path, query) => {
			if (location.origin !== origin || location.pathname.replace(/\/$/, '') !== path.replace(/\/$/, '')) return null;
			const video = document.querySelector('#megaplay-player video, .jwplayer video, video');
			const exact = location.pathname === path && location.search === query;
			if (video?.mediaKeys || video?.srcObject) return { exact, frameMatched: true, encrypted: true };
			let item;
			try {
				item = globalThis.jwplayer?.('megaplay-player')?.getPlaylistItem?.() ||
					globalThis.jwplayer?.()?.getPlaylistItem?.();
			} catch { /* Some player builds still expose a native video source. */ }
			const sources = new Map();
			function add(raw, label, type, height) {
				if (typeof raw !== 'string' || !raw) return;
				const url = URL.parse(raw, location.href);
				if (!url || url.protocol !== 'https:' || url.username || url.password ||
					!(/\.(?:mp4|webm|mkv|m3u8|mpd)$/i.test(url.pathname) || ['mp4', 'video/mp4'].includes(type))) return;
				if (!sources.has(url.href) || (!sources.get(url.href).height && height)) {
					sources.set(url.href, { url: url.href, label, type, height });
				}
			}
			for (const source of (Array.isArray(item?.sources) ? item.sources.slice(0, 25) : [])) {
				add(source.file, typeof source.label === 'string' ? source.label.slice(0, 80) : '', source.type);
			}
			add(item?.file, typeof item?.label === 'string' ? item.label.slice(0, 80) : 'Video', item?.type);
			for (const source of video?.querySelectorAll('source[src]') || []) {
				add(source.src, source.getAttribute('label') || 'Video', source.type);
			}
			add(video?.currentSrc || video?.getAttribute('src'), 'Video');
			if (!sources.size) {
				const manifests = [...new Set(performance.getEntriesByType('resource')
					.map((entry) => entry.name)
					.filter((url) => /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(url)))];
				if (manifests.length === 1) add(manifests[0], 'Automatic quality');
			}
			const masters = [...sources.values()].filter((source) => /\.m3u8(?:[?#]|$)/i.test(source.url));
			const manifests = [];
			await Promise.all(masters.slice(0, 3).map(async (source) => {
				try {
					const response = await fetch(source.url, { signal: AbortSignal.timeout(3000) });
					manifests.push(response.status);
					if (!response.ok || !response.body) return;
					const reader = response.body.getReader();
					let text = '';
					const decoder = new TextDecoder();
					try {
						while (text.length < 64_000) {
							const { value, done } = await reader.read();
							if (done) break;
							text += decoder.decode(value, { stream: true });
						}
					} finally { void reader.cancel().catch(() => {}); }
					text = text.trimStart();
					if (!text.startsWith('#EXTM3U')) return;
					const variants = [...text.matchAll(/^#EXT-X-STREAM-INF:([^\r\n]+)\r?\n(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*[ \t]*([^#\s][^\r\n]*)/gm)];
					for (const [, attributes, uri] of variants.slice(0, 24)) {
						const height = Number(/(?:^|,)\s*RESOLUTION=\d+x(\d{2,4})(?=,|$)/i.exec(attributes)?.[1]);
						if (!height) continue;
						const variant = URL.parse(uri.trim(), response.url || source.url);
						if (!variant) continue;
						if (/(?:^|,)\s*AUDIO=/i.test(attributes) || !/\.m3u8$/i.test(variant.pathname)) {
							// The master retains audio groups and lets the coordinator select the exact height.
							const master = new URL(source.url);
							master.hash = `veloce-height=${height}`;
							add(master.href, `${height}p`, 'hls', height);
						} else {
							add(variant.href, `${height}p`, 'hls', height);
						}
					}
				} catch (error) { manifests.push(error.name); }
			}));
			return { exact, frameMatched: true, playerReady: Boolean(item || video), sources: [...sources.values()], manifests };
		}
	}).then((results) => results.find(({ result }) => result?.exact)?.result ??
		results.find(({ result }) => result?.frameMatched)?.result ?? {});
	const inspect = async (attempt) => {
		const result = await probe().catch((error) => ({ scriptError: error.name }));
		if (debug) traceAnikoto('Player probe', {
			attempt, sources: result.sources?.length ?? 0, manifests: result.manifests,
			frameMatched: result.frameMatched === true, playerReady: result.playerReady === true,
			encrypted: result.encrypted === true, scriptError: result.scriptError
		});
		return result;
	};
	const first = await inspect(1);
	if (first.encrypted || first.sources?.length) return first;
	await chrome.scripting.executeScript({
		target: { tabId },
		args: [embed.href],
		func: (url) => {
			const frame = [...document.querySelectorAll('#player-wrapper #player iframe[src]')].find((item) => item.src === url);
			if (!frame) return;
			return new Promise((resolve) => {
				const loaded = () => {
					clearTimeout(timeout);
					frame.removeEventListener('load', loaded);
					resolve();
				};
				const timeout = setTimeout(loaded, 2000);
				frame.addEventListener('load', loaded, { once: true });
			});
		}
	}).catch(() => {});
	const second = await inspect(2);
	if (!backgroundEpisode || second.encrypted || second.sources?.length) return second;
	await new Promise((resolve) => setTimeout(resolve, 3000));
	return inspect(3);
}

const anikotoBatch = globalThis.__veloceCreateAnikotoBatch({
	api: chrome,
	ensureConnected,
	historyReady: async () => {
		if (!downloadHistoryReady && await ensureConnected()) await refreshDownloadHistory();
		return downloadHistoryReady;
	},
	getBaseDirectory: () => selectedDirectory || settings?.baseDirectory || settings?.base_dir,
	getDownloads: () => downloads,
	controlDownload: sendDownloadControl,
	publishGroups: (groups) => broadcastToExtension({ type: 'VELOCE_ANIKOTO_GROUPS', groups }),
	readPlayer: readAnikotoPlayerSources,
	notify,
	prepareFolders: (payload) => sendAnikotoBatchRequest('PREPARE_ANIKOTO_FOLDERS', payload),
	trace: traceAnikoto,
	queueEpisode: async (payload, debug) => {
		const result = await sendAnikotoBatchRequest('NEW_DOWNLOAD', payload);
		if (debug && result?.id) anikotoTraceJobs.set(result.id, { started: false });
		return result;
	}
});

function sendAnikotoBatchRequest(type, payload, timeoutMs = 8000) {
	return new Promise((resolve) => {
		const requestId = crypto.randomUUID();
		const finish = (result) => {
			batchRequests.delete(requestId);
			clearTimeout(timeout);
			resolve(result);
		};
		const timeout = setTimeout(() => finish('offline'), timeoutMs);
		batchRequests.set(requestId, finish);
		void wsSendAsync({ type, requestId, payload }).then((sent) => {
			if (!sent) finish('offline');
		}, () => finish('offline'));
	});
}

// ── Messages from popup & content scripts ─────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	switch (msg.type) {
		case 'VELOCE_PREFETCH_IG_EMBED': {
			const source = URL.parse(_sender.url || '');
			const key = normalizeFormatUrl(msg.url);
			if (_sender.frameId === 0 && _sender.tab?.id === foregroundTabId && source &&
				globalThis.__veloceMedia.siteId(source) === 'instagram' && normalizeFormatUrl(source.href) === key &&
				!getFormatCache(key)?.length) {
				void resolvePublicInstagramFormat(key);
			}
			return false;
		}
		case 'VELOCE_ANIKOTO_BATCH': {
			if (_sender.frameId !== 0 || _sender.tab?.id == null) return false;
			const page = URL.parse(_sender.url || '');
			if (!page || !/^(?:www\.)?anikototv\.bz$/.test(page.hostname) || !page.pathname.startsWith('/watch/')) return false;
			const quality = settings?.playlistFormats?.videoQuality;
			let action;
			if (msg.action === 'catalog') {
				action = anikotoBatch.seasonCount(_sender.tab.id, page.href);
			} else if (msg.action === 'singleFolder') {
				sendResponse(anikotoBatch.singleFolder(msg.title, page.href));
				return false;
			} else if (msg.action === 'download') {
				const payload = { ...msg.payload, pageUrl: page.href, playlist: false };
				action = new Promise((resolve) => {
					const reply = (result) => {
						clearTimeout(timeout);
						if (msg.debug === true && result.error) traceAnikoto('Queue failed', { timedOut: result.timedOut === true });
						resolve(result);
					};
					const timeout = setTimeout(() => reply({
						error: 'Veloce did not confirm the download. Check the queue before retrying.', timedOut: true
					}), 20_000);
					void startDownload(payload, _sender.tab.id, { reply, debug: msg.debug === true }).then((sent) => {
						if (!sent) reply({ error: 'Could not reach the Veloce coordinator.' });
					}, () => reply({ error: 'Could not submit the download to Veloce.' }));
				});
			} else if (msg.action === 'chooseFolder') {
				action = (async () => {
					if (!await ensureConnected()) return { error: 'Connect Veloce to browse folders.' };
					const result = await sendAnikotoBatchRequest('REQUEST_DIRECTORY_PICKER', { temporary: true }, 120_000);
					return result === 'offline' ? { error: 'The folder picker did not respond.' } : result;
				})();
			} else if (msg.action === 'openFolder') {
				action = anikotoBatch.openFolder(page.href, msg.baseDirectory, msg.series, msg.season);
			} else if (msg.action === 'preview') {
				action = anikotoBatch.preview(_sender.tab.id, page.href, msg.allSeasons === true, quality === 'best' ? 2160 : Number(quality) || 720);
			} else if (msg.action === 'confirm') {
				action = anikotoBatch.confirm(_sender.tab.id, page.href, msg.planId, msg.startHere === true, msg.quality, msg.baseDirectory, msg.debug === true);
			} else if (msg.action === 'stop') {
				action = anikotoBatch.stop();
			} else {
				return false;
			}
			void action.then((result) => sendResponse(result || { ok: true }), () => sendResponse({ error: 'Could not prepare the Anikoto batch.' }));
			return true;
		}
		case 'VELOCE_ANIKOTO_PLAYER_SOURCES': {
			const page = URL.parse(_sender.url || '');
			const embed = URL.parse(msg.frameUrl || '');
			if (!page || !/^(?:www\.)?anikototv\.bz$/.test(page.hostname) || !page.pathname.startsWith('/watch/') ||
				_sender.frameId !== 0 || _sender.tab?.id == null || embed?.protocol !== 'https:' ||
				embed.hostname !== 'megaplay.buzz' || !embed.pathname.startsWith('/stream/')) return false;
			void readAnikotoPlayerSources(_sender.tab.id, embed.href, msg.debug === true)
				.then(sendResponse, () => sendResponse({}));
			return true;
		}
		case 'VELOCE_ANSWER_REPEAT':
			void answerRepeatDownload(msg.notificationId, msg.confirm === true).catch(console.error);
			return false;
		case 'VELOCE_CONNECT':
			(async () => {
				if (await ensureConnected()) await wsSendAsync({ type: 'GET_DOWNLOAD_SNAPSHOT' });
				sendResponse({ connected, downloads, selectedDirectory, settings, groups: await anikotoBatch.groups() });
			})();
			return true;

		case 'VELOCE_GOOGLE_DRIVE_FILE_SIZE': {
			const fileId = driveFileId(_sender.url);
			if (!fileId) return false;
			(async () => {
				let size;
				if (_sender.tab?.id != null && Number.isInteger(_sender.frameId)) {
					try {
						const [result] = await chrome.scripting.executeScript({
							target: { tabId: _sender.tab.id, frameIds: [_sender.frameId] },
							world: 'MAIN',
							args: [fileId],
							func: (expectedId) => {
								if (location.hostname !== 'drive.google.com' || !location.pathname.split('/').includes(expectedId)) return null;
								const file = window.viewerData?.itemJson;
								if (!Array.isArray(file) || !file[11]?.startsWith?.('video/')) return null;
								const bytes = Number(file[25]?.[2]);
								return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
							}
						});
						size = result?.result;
					} catch { /* Fall back to the coordinator's known length. */ }
				}
				const row = size ? null : Object.values(downloads).find((item) =>
					Number.isSafeInteger(item.total) && item.total > 0 && driveFileId(item.sourceUrl) === fileId
				);
				sendResponse({ bytes: size || row?.total || null });
			})();
			return true;
		}

		case 'VELOCE_SAVE_DIRECTORY':
			sendResponse({ path: selectedDirectory || settings?.baseDirectory || null });
			return false;

		case 'VELOCE_GET_STATE':
			(async () => {
				await ensureConnected(3000);
				const really = await isCoordinatorLinkedAsync();
				if (connected && !really) setConnected(false);
				else if (!connected && really) setConnected(true);
				sendResponse({ connected: really, downloads, selectedDirectory, settings });
			})();
			return true;

		case 'VELOCE_INTERCEPT_LOG':
			interceptLog(`content: ${msg.step || 'event'}`, msg.detail);
			sendResponse({ ok: true });
			return false;

		case 'VELOCE_SET_SETTINGS':
			(async () => {
				await ensureConnected();
				sendResponse({ ok: wsSend({ type: 'SET_SETTINGS', payload: msg.payload }) });
			})();
			return true;

		case 'VELOCE_GET_SETTINGS':
			(async () => {
				await ensureConnected();
				sendResponse({ ok: wsSend({ type: 'GET_SETTINGS' }) });
			})();
			return true;

		case 'VELOCE_NEW_DOWNLOAD':
			(async () => {
				if (msg.payload?.playlist || !['youtube', 'instagram'].includes(msg.payload?.source)) {
					sendResponse({ ok: await startDownload(msg.payload, _sender.tab?.id) });
					return;
				}
				const deadline = setTimeout(() => sendResponse({
					error: 'The coordinator has not confirmed this download. Check Veloce before retrying.'
				}), 25_000);
				const reply = (result) => {
					clearTimeout(deadline);
					sendResponse(result);
				};
				try {
					if (!await startDownload(msg.payload, _sender.tab?.id, { reply })) reply({ ok: false });
				} catch {
					reply({ error: 'Could not submit this download to the coordinator.' });
				}
			})();
			return true;

		case 'VELOCE_LIST_FORMATS':
			listFormats(msg.url, sendResponse, _sender, msg.force === true);
			return true;

		case 'VELOCE_YOUTUBE_TITLE': {
			const media = globalThis.__veloceMedia;
			const url = URL.parse(media.normalizeFormatUrl(msg.url));
			const sender = URL.parse(_sender.url || '');
			if (_sender.frameId !== 0 || !sender || media.siteId(sender) !== 'youtube' ||
				url?.origin !== 'https://www.youtube.com') return false;
			const id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/shorts\/([\w-]+)$/.exec(url.pathname)?.[1];
			if (!/^[\w-]{11}$/.test(id || '')) return false;
			const endpoint = new URL('https://www.youtube.com/oembed');
			endpoint.searchParams.set('url', `https://www.youtube.com/watch?v=${id}`);
			endpoint.searchParams.set('format', 'json');
			void fetch(endpoint, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(6000) })
				.then((response) => response.ok ? response.json() : null)
				.then((data) => sendResponse({ title: typeof data?.title === 'string' ? data.title.trim() : null }),
					() => sendResponse({ title: null }));
			return true;
		}

		case 'VELOCE_YOUTUBE_PLAYER_FORMATS': {
			const page = URL.parse(_sender.url || '');
			const url = URL.parse(msg.url || '');
			const media = globalThis.__veloceMedia;
			if (_sender.frameId !== 0 || _sender.tab?.id == null || !page || !url ||
				media.siteId(page) !== 'youtube' || normalizeFormatUrl(page.href) !== normalizeFormatUrl(url.href)) return false;
			const id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/shorts\/([\w-]+)$/.exec(url.pathname)?.[1];
			if (!/^[\w-]{11}$/.test(id || '')) return false;
			void chrome.scripting.executeScript({
				target: { tabId: _sender.tab.id },
				world: 'MAIN',
				func: media.readYouTubePlayerFormats,
				args: [id]
			}).then(([result]) => sendResponse(result?.result || []), () => sendResponse([]));
			return true;
		}

		case 'VELOCE_PEEK_FORMATS': {
			const key = normalizeFormatUrl(msg.url);
			const cached = getFormatCache(key);
			traceFormats('peek', { url: key, hit: !!cached?.length, count: cached?.length ?? 0 });
			sendResponse(cached?.length ? { formats: cached, cached: true } : { formats: [] });
			return false;
		}

		case 'VELOCE_PREFETCH_FORMATS':
			void prefetchForForegroundTab(_sender.tab?.id, () => prefetchFormats(msg.url));
			return false;

		case 'VELOCE_PREFETCH_BATCH':
			void prefetchForForegroundTab(_sender.tab?.id, () => prefetchBatch(msg.urls));
			return false;

		case 'VELOCE_PREFETCH_FOCUS': {
			if (!isForegroundTab(_sender.tab?.id)) return false;
			const keep = new Set(
				(Array.isArray(msg.keep) ? msg.keep : [])
					.map((u) => normalizeFormatUrl(u))
					.filter(Boolean)
			);
			for (let i = prefetchQueue.length - 1; i >= 0; i--) {
				const key = prefetchQueue[i];
				if (!keep.has(key)) {
					prefetchQueue.splice(i, 1);
					prefetchQueued.delete(key);
				}
			}
			drainPrefetchQueue();
			return false;
		}

		case 'VELOCE_AM_I_FOREGROUND':
			(async () => {
				if (foregroundRefresh) await foregroundRefresh;
				else if (foregroundTabId == null) await refreshForegroundTab();
				sendResponse({ active: isForegroundTab(_sender.tab?.id) });
			})();
			return true;

		case 'VELOCE_WARMUP':
			connectWs();
			return false;

		case 'VELOCE_CONTROL':
			void (msg.downloadId?.startsWith('anikoto-')
				? anikotoBatch.controlGroup(msg.downloadId, msg.action)
				: sendDownloadControl(msg.action, msg.downloadId)).then((ok) => sendResponse({ ok }), () => sendResponse({ ok: false }));
			return true;

		case 'VELOCE_PLAYLIST_TRACKS':
			(async () => {
				if (!await ensureConnected()) return sendResponse(null);
				const requestId = crypto.randomUUID();
				const finish = (tracks) => {
					clearTimeout(timer);
					pendingPlaylistTracks.delete(requestId);
					sendResponse(tracks);
				};
				const timer = setTimeout(() => finish(null), 5000);
				pendingPlaylistTracks.set(requestId, finish);
				if (!await wsSendAsync({ type: 'GET_PLAYLIST_TRACKS', requestId, downloadId: msg.downloadId })) {
					pendingPlaylistTracks.get(requestId)?.(null);
				}
			})();
			return true;

		case 'VELOCE_OPEN_PLAYLIST_TRACK':
			(async () => {
				if (msg.downloadId?.startsWith('anikoto-')) {
					return sendResponse({ ok: await anikotoBatch.controlGroup(msg.downloadId, 'OPEN_FILE', msg.index) });
				}
				if (await ensureConnected()) await wsSendAsync({
					type: 'OPEN_PLAYLIST_TRACK', downloadId: msg.downloadId, index: msg.index
				});
				sendResponse(null);
			})();
			return true;

		case 'VELOCE_DIRECTORY_PICKER':
			(async () => {
				await ensureConnected();
				sendResponse({ ok: wsSend({ type: 'REQUEST_DIRECTORY_PICKER' }) });
			})();
			return true;

		default:
			return false;
	}
});

async function setupContextMenus() {
	if (!chrome.contextMenus) return;
	await chrome.contextMenus.removeAll();
	chrome.contextMenus.create({
		id: 'veloce-download-link',
		title: 'Download link with Veloce',
		contexts: ['link']
	});
	chrome.contextMenus.create({
		id: 'veloce-download-media',
		title: 'Download media with Veloce',
		contexts: ['image', 'video', 'audio']
	});
	chrome.contextMenus.create({
		id: 'veloce-download-page-links',
		title: 'Download all media links on page',
		contexts: ['page']
	});
}

const VIDEO_HOST = /youtube\.com|youtu\.be|instagram\.com|tiktok\.com|twitter\.com|x\.com|vimeo\.com|facebook\.com|twitch\.tv|mediafire\.com/i;

function needsFormatPicker(url) {
	if (!url || !/^https?:/i.test(url)) return false;
	try {
		const u = new URL(url);
		if (/mediafire\.com/i.test(u.hostname) && /\/file\//i.test(u.pathname)) return true;
		if (!VIDEO_HOST.test(u.hostname)) return false;
		if (INTERCEPT_MEDIA_EXT.test(u.pathname)) return false;
		if (/googlevideo\.com/i.test(u.hostname)) return false;
		return true;
	} catch {
		return false;
	}
}

function isManifestMediaUrl(url) {
	if (!url || !/^https?:/i.test(url)) return false;
	try {
		const host = new URL(url).hostname.toLowerCase();
		if (host === 'manifest.googlevideo.com' || host.endsWith('.manifest.googlevideo.com')) {
			return true;
		}
	} catch { /* ignore */ }
	const u = url.toLowerCase();
	return (
		u.includes('.m3u8') ||
		u.includes('.mpd') ||
		u.includes('/manifest/') ||
		u.includes('playlist_type') ||
		/\bformat=m3u8/i.test(u)
	);
}

function shouldUseDirectUrl(url) {
	if (!url || !/^https?:/i.test(url)) return false;
	if (isManifestMediaUrl(url)) return false;
	if (needsFormatPicker(url)) return false;
	try {
		const u = new URL(url);
		return INTERCEPT_MEDIA_EXT.test(u.pathname) || isInterceptableMediaUrl(url);
	} catch {
		return false;
	}
}

/** Fallback when the content script is not reachable (e.g. tab just opened). */
async function resolveContextMediaInTab(tabId, srcUrl, mediaType) {
	try {
		const resp = await chrome.tabs.sendMessage(tabId, {
			type: 'VELOCE_RESOLVE_CONTEXT_MEDIA',
			srcUrl,
			mediaType
		});
		if (resp?.ok) return resp;
	} catch { /* content script unavailable */ }

	try {
		const results = await chrome.scripting.executeScript({
			target: { tabId },
			func: (src, type) => {
				const pageUrl = location.href.split('#')[0];
				const host = location.hostname.toLowerCase();
				if (/^(blob:|data:|mediastream:)/i.test(src || '')) {
					if (host.includes('youtube.com') || host === 'youtu.be') {
						try {
							const u = new URL(location.href);
							if (u.pathname === '/watch' && u.searchParams.get('v')) {
								const url = `https://www.youtube.com/watch?v=${u.searchParams.get('v')}`;
								return { ok: true, url, pageUrl, needsFormatMenu: true };
							}
							const shorts = u.pathname.match(/^\/shorts\/([^/?#]+)/);
							if (shorts) {
								const url = `https://www.youtube.com/shorts/${shorts[1]}`;
								return { ok: true, url, pageUrl, needsFormatMenu: true };
							}
						} catch { /* ignore */ }
					}
					if (host.includes('instagram.com') && /\/(p|reel|tv)\//i.test(location.pathname)) {
						const url = pageUrl.split('?')[0].replace(/\/reels\//i, '/reel/');
						return { ok: true, url, pageUrl, needsFormatMenu: true };
					}
					return { ok: false };
				}
				if (/^https?:/i.test(src || '')) {
					return { ok: true, url: src, pageUrl, needsFormatMenu: false, directUrl: src };
				}
				if (type === 'video' && host.includes('youtube.com')) {
					try {
						const u = new URL(location.href);
						if (u.pathname === '/watch' && u.searchParams.get('v')) {
							const url = `https://www.youtube.com/watch?v=${u.searchParams.get('v')}`;
							return { ok: true, url, pageUrl, needsFormatMenu: true };
						}
					} catch { /* ignore */ }
				}
				return { ok: false };
			},
			args: [srcUrl, mediaType]
		});
		return results?.[0]?.result || null;
	} catch {
		return null;
	}
}

async function downloadFromContext(url, tabId, opts = {}) {
	if (!url && !opts.mediaType) return;

	const { veloce_base_dir } = await chrome.storage.local.get('veloce_base_dir');
	const baseDirectory = veloce_base_dir || selectedDirectory || undefined;
	let resolvedUrl = url;
	let directUrl;
	let pageUrl = opts.pageUrl;

	if (BROWSER_ONLY_URL.test(url || '') && tabId != null) {
		const resolved = await resolveContextMediaInTab(tabId, url, opts.mediaType);
		if (resolved?.needsFormatMenu && resolved.url) {
			await openInterceptFormatMenu(tabId, {
				listUrl: resolved.url,
				pageUrl: resolved.pageUrl || opts.pageUrl,
				fileName: 'download'
			});
			return;
		}
		if (resolved?.url) {
			resolvedUrl = resolved.url;
			directUrl = resolved.directUrl;
			pageUrl = resolved.pageUrl || pageUrl;
		} else {
			const inline = /^data:/i.test(url) ? parseDataUrl(url) : null;
			const blob = inline ?? await materializeBlobUrl(tabId, url);
			if (blob) {
				await startBlobDownload({
					...blob,
					fileName: 'download',
					baseDirectory,
					sourceUrl: url,
					pageUrl: pageUrl || opts.pageUrl
				});
				return;
			}
			notify(
				`veloce-context-blob-${Date.now()}`,
				'Veloce',
				'Could not resolve this media — use the Veloce badge on the page instead.'
			);
			return;
		}
	}

	if (resolvedUrl && needsFormatPicker(resolvedUrl)) {
		await openInterceptFormatMenu(tabId, {
			listUrl: resolvedUrl,
			pageUrl: pageUrl || resolvedUrl,
			fileName: 'download'
		});
		return;
	}

	if (BROWSER_ONLY_URL.test(resolvedUrl || '')) {
		notify(
			`veloce-context-proto-${Date.now()}`,
			'Veloce',
			'Browser-only media URL — use the Veloce badge on the page instead.'
		);
		return;
	}

	let fileName = 'download';
	try {
		const parts = new URL(directUrl || resolvedUrl).pathname.split('/').filter(Boolean);
		fileName = decodeURIComponent(parts.pop() || 'download');
	} catch { /* keep default */ }

	const payload = {
		url: resolvedUrl,
		fileName,
		baseDirectory,
		threads: 8,
		pageUrl
	};
	if (directUrl && shouldUseDirectUrl(directUrl)) {
		payload.directUrl = directUrl;
	} else if (shouldUseDirectUrl(resolvedUrl)) {
		payload.directUrl = resolvedUrl;
	}

	await startDownload(payload, tabId);
}

if (chrome.contextMenus) {
	chrome.contextMenus.onClicked.addListener(async (info, tab) => {
		if (info.menuItemId === 'veloce-download-link') {
			await downloadFromContext(info.linkUrl, tab?.id, { pageUrl: info.pageUrl });
		} else if (info.menuItemId === 'veloce-download-media') {
			await downloadFromContext(info.srcUrl || info.linkUrl, tab?.id, {
				mediaType: info.mediaType,
				pageUrl: info.pageUrl
			});
		} else if (info.menuItemId === 'veloce-download-page-links' && tab?.id != null) {
			try {
				const results = await chrome.scripting.executeScript({
					target: { tabId: tab.id },
					func: () => {
						const re = /\.(mp4|mkv|webm|avi|mov|m4v|mp3|wav|flac|ogg|m4a|zip|rar|7z|tar|gz|bz2|pdf|iso)(\?|#|$)/i;
						return Array.from(document.querySelectorAll('a[href]'))
							.map((a) => a.href)
							.filter((h) => /^https?:/i.test(h) && re.test(h));
					}
				});
				const urls = [...new Set((results?.[0]?.result) || [])];
				for (const u of urls) await downloadFromContext(u, tab?.id);
				notify(`veloce-pagelinks-${Date.now()}`, 'Veloce', `Queued ${urls.length} link(s) from the page.`);
			} catch (e) {
				console.warn('[Veloce] page-links scan failed', e);
			}
		}
	});
}

chrome.runtime.onInstalled.addListener((details) => {
	chrome.storage.local.set({ veloce_intercept: true });
	void chrome.alarms.clear('veloce-keepalive');
	void setupContextMenus().catch((error) => console.warn('[Veloce] Could not set up context menus', error));
	void connectCoordinator();
	if (details.reason === 'update' || details.reason === 'install') {
		void reinjectContentOnActiveTab();
	}
});

chrome.runtime.onStartup.addListener(() => {
	void connectCoordinator();
	anikotoBatch.wake();
});

chrome.runtime.onConnect.addListener((port) => {
	if (!['veloce-popup', 'veloce-busy'].includes(port.name)) return;

	livePorts.add(port);
	if (!connected) connectWs();

	port.onMessage.addListener((msg) => {
		if (msg?.type === 'ping') {
			try { port.postMessage({ type: 'pong', connected }); } catch { /* ignore */ }
		}
	});

	port.onDisconnect.addListener(() => {
		livePorts.delete(port);
	});
});

chrome.tabs.onActivated.addListener(() => {
	void refreshForegroundTab().then(() => reinjectContentOnActiveTab(true));
});
chrome.windows.onFocusChanged.addListener((windowId) => {
	if (windowId !== chrome.windows.WINDOW_ID_NONE) void refreshForegroundTab();
});
void refreshForegroundTab();
