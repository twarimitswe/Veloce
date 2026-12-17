// Veloce content script — finds downloadable resources on the page, shows a
// floating navy badge on each, and opens a format picker that starts a download
// immediately when the user picks one.

(function () {
	let contentSession;
	try {
		contentSession = chrome.runtime.id + '@' + chrome.runtime.getManifest().version;
	} catch {
		return;
	}
	if (window.__veloceContentSession === contentSession && window.__veloceContentAlive?.()) return;
	if (window.__veloceContentTeardown) {
		try { window.__veloceContentTeardown(); } catch { /* ignore */ }
	}
	window.__veloceContentSession = contentSession;
	const teardownFns = [];
	const { normalizeFormatUrl, mediaFormat, sanitizeName, urlLeaf, fileExtension, siteId, watchNavigation, hostIs } = globalThis.__veloceMedia;
	const { browserOwnsDownload, driveFileId } = globalThis.__veloceBrowserDownloads;

	// Debug logging removed

	// Page hook is injected via manifest MAIN-world content_script — no backup <script> tag.

	const FILE_EXT = /\.(mp4|mkv|webm|avi|mov|m4v|mp3|wav|flac|ogg|m4a|zip|rar|7z|tar|gz|bz2|pdf|png|jpe?g|gif|webp|svg|docx?|xlsx?|pptx?|csv|json|xml|iso)(\?|#|$)/i;
	const encryptedPlayers = new WeakSet();
	const VIDEO_DOMAINS = ['youtube.com', 'youtu.be', 'instagram.com', 'tiktok.com', 'twitter.com', 'x.com', 'vimeo.com', 'facebook.com', 'twitch.tv'];
	const isVideoHost = (host) => VIDEO_DOMAINS.some((domain) => hostIs(host, domain));
	const CDN_IMAGE = /fbcdn\.net|cdninstagram\.com/i;
	const CARD_WATCH_ATTR = 'data-veloce-card-watch';

	/** Site handlers — see extension/static/sites/*.js */
	let activeSite = null;
	let navigationCleanup;
	let yt = null;
	let ig = null;
	let omni = null;
	let mf = null;
	let od = null;
	let gd = null;
	let anikoto = null;

	function initSiteHandlers(ctx) {
		navigationCleanup?.();
		activeSite?.disconnect?.();
		activeSite = window.__veloceCreateSiteHandler(ctx);
		const handler = (id) => activeSite?.id === id ? activeSite : null;
		yt = handler('youtube');
		ig = handler('instagram');
		omni = handler('omnisave');
		mf = handler('mediafire');
		od = handler('opendrive');
		gd = handler('googledrive');
		anikoto = handler('anikoto');
		activeSite?.onInit?.();
		navigationCleanup = activeSite?.hookNavigation?.();
	}

	function isYoutubeHost() { return !!yt?.isHost?.(); }
	function isInstagramHost() { return !!ig?.isHost?.(); }
	function isInstagramStoriesPage() { return !!ig?.isStoriesPage?.(); }
	function isInstagramPostPage() { return !!ig?.isPostPage?.(); }
	function isYoutubeWatchPage() { return !!yt?.isWatchPage?.(); }
	function canonicalYoutubeUrl(href) { return yt?.canonicalUrl?.(href) ?? null; }
	function canonicalInstagramPostUrl(href) { return ig?.canonicalPostUrl?.(href) ?? null; }
	function canonicalInstagramStoryUrl(href) { return ig?.canonicalStoryUrl?.(href) ?? null; }
	function findYoutubeFeedCard(el) { return yt?.findFeedCard?.(el) ?? null; }
	function findYoutubeWatchUrl(el) { return yt?.findWatchUrl?.(el) ?? null; }
	function findYoutubeLayoutElInCard(card) { return yt?.findLayoutElInCard?.(card) ?? null; }
	function findPostUrl(el) { return ig?.findPostUrl?.(el) ?? null; }

	function isHttpUrl(url) {
		try {
			const p = new URL(url).protocol;
			return p === 'http:' || p === 'https:';
		} catch {
			return false;
		}
	}

	function isBrowserOnlyUrl(url) {
		try {
			const p = new URL(url).protocol;
			return p === 'blob:' || p === 'data:' || p === 'mediastream:';
		} catch {
			return /^blob:|^data:|^mediastream:/i.test(url || '');
		}
	}

	let extensionDead = false;
	let extensionReloadWarned = false;
	let reloadBannerEl = null;

	function isExtensionInvalidatedError(e) {
		const s = String(e?.message || e || '');
		return /invalidated/i.test(s);
	}

	function stopExtensionTimers() {
		if (suspendTimer) {
			clearTimeout(suspendTimer);
			suspendTimer = null;
		}
		stopCaptureObservation();
	}

	function showReloadBanner() {
		if (reloadBannerEl?.isConnected) return;
		try {
			reloadBannerEl = document.createElement('div');
			reloadBannerEl.textContent = 'Veloce was updated — refresh this page (F5)';
			reloadBannerEl.setAttribute(
				'style',
				'position:fixed;bottom:16px;right:16px;z-index:2147483647;pointer-events:auto;' +
				'padding:10px 14px;background:#001833;color:#fff;border:1px solid #fff;' +
				'font:600 12px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.45);cursor:default'
			);
			(document.body || document.documentElement).appendChild(reloadBannerEl);
		} catch { /* ignore */ }
	}

	function markExtensionDead(reason) {
		if (extensionDead) return;
		extensionDead = true;
		stopExtensionTimers();
		if (!extensionReloadWarned) {
			extensionReloadWarned = true;
			console.warn('[Veloce] Extension was reloaded — refresh this page (F5) to continue.', reason || '');
			showReloadBanner();
		}
	}

	window.addEventListener('error', (e) => {
		if (isExtensionInvalidatedError(e.error)) {
			markExtensionDead(e.error);
			e.preventDefault();
		}
	}, true);
	window.addEventListener('unhandledrejection', (e) => {
		if (isExtensionInvalidatedError(e.reason)) {
			markExtensionDead(e.reason);
			e.preventDefault();
		}
	});

	function extensionAlive() {
		if (extensionDead) return false;
		try {
			if (typeof chrome === 'undefined') return false;
			const rt = chrome.runtime;
			if (!rt) return false;
			const id = rt.id;
			return typeof id === 'string' && id.length > 0;
		} catch (e) {
			markExtensionDead(e);
			return false;
		}
	}

	function safeSendMessage(msg, callback) {
		if (!extensionAlive()) {
			callback?.(undefined);
			return;
		}
		try {
			rtSendMessage(msg, callback);
		} catch (e) {
			if (isExtensionInvalidatedError(e)) markExtensionDead(e);
			callback?.(undefined);
		}
	}

	function rtSendMessage(msg, callback) {
		chrome.runtime.sendMessage(msg, (r) => {
			const err = chrome.runtime.lastError;
			if (err) {
				if (isExtensionInvalidatedError(err)) markExtensionDead(err);
				callback?.(undefined);
				return;
			}
			callback?.(r);
		});
	}

	function safeConnect(name) {
		if (!extensionAlive()) return null;
		try {
			return chrome.runtime.connect({ name });
		} catch (e) {
			if (isExtensionInvalidatedError(e)) markExtensionDead(e);
			return null;
		}
	}

	function githubBlobToRaw(url) {
		try {
			const u = new URL(url);
			const host = u.hostname.toLowerCase();
			if (!host.endsWith('github.com') || host === 'raw.githubusercontent.com') return null;
			const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
			if (!m) return null;
			return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`;
		} catch {
			return null;
		}
	}

	function isGithubRawUrl(url) {
		try {
			return /raw\.githubusercontent\.com/i.test(new URL(url).hostname);
		} catch {
			return false;
		}
	}

	function isGithubRepoBrowseUrl(url) {
		try {
			const u = new URL(url);
			const host = u.hostname.toLowerCase();
			if (!host.endsWith('github.com') || host === 'raw.githubusercontent.com') return false;
			if (/\/blob\//i.test(u.pathname)) return false;
			return /^\/[^/]+\/[^/]+\/?$/.test(u.pathname) || /\/tree\//i.test(u.pathname);
		} catch {
			return false;
		}
	}

	function resolveGithubListUrl(url) {
		if (!url) return null;
		return githubBlobToRaw(url) || (isGithubRawUrl(url) ? url : null);
	}

	function formatsForGithubUrl(url) {
		const fetchUrl = resolveGithubListUrl(url);
		if (!fetchUrl) return null;
		try {
			const name = decodeURIComponent(new URL(fetchUrl).pathname.split('/').pop() || 'download');
			const dot = name.lastIndexOf('.');
			const ext = dot > 0 ? name.slice(dot) : '.bin';
			return [{ id: 'direct', label: name, url: fetchUrl, ext, fileName: name }];
		} catch {
			return null;
		}
	}

	function resolveInterceptListUrl(pageUrl, interceptUrl) {
		if (mf?.isHost?.() && mf.isFilePage(pageUrl)) {
			return mf.canonicalFilePageUrl(pageUrl) || pageUrl;
		}
		if (interceptUrl && isInterceptableMediaUrl(interceptUrl) && !isInterceptTrapUrl(interceptUrl)) {
			return interceptUrl;
		}
		if (pageUrl && isHttpUrl(pageUrl)) return pageUrl;
		return interceptUrl || pageUrl || '';
	}

	function formatsFromDownloadAnchor(anchor) {
		const href = anchor?.href;
		if (!href || !isHttpUrl(href)) return null;
		const originalName = urlLeaf(href) || 'download';
		let fileName = anchor.getAttribute('download') || originalName;
		const extension = fileExtension;
		if (!extension.test(fileName)) fileName += extension.exec(originalName)?.[0] || '';
		const ext = extension.exec(fileName)?.[0] || '';
		const dot = ext ? fileName.length - ext.length : -1;
		let formats = [{ id: 'intercept', label: dot > 0 ? fileName.slice(0, dot).replace(/_/g, ' ') : fileName, url: href, ext, fileName, kind: 'direct' }];
		if (omni?.patchDownloadAnchorFormats) {
			formats = omni.patchDownloadAnchorFormats(formats, fileName, href);
		}
		return formats;
	}

	function playerSource(element) {
		const selected = element.currentSrc || element.src;
		if (!element.matches('video, audio')) return { url: selected };
		if (element.srcObject || element.mediaKeys || encryptedPlayers.has(element)) return {};
		const candidates = [...element.children].filter((child) => child.matches('source[src]'));
		const declared = selected ? candidates.find((child) => child.src === selected)
			: candidates.length === 1 ? candidates[0] : undefined;
		return { url: selected || declared?.src, mime: declared?.type?.split(';')[0].trim().toLowerCase() };
	}

	function directPlayerFormats(element, resolvedUrl) {
		if (!isPlayerAnchor(element)) return null;
		const { url: source, mime } = playerSource(element);
		if (!source || (resolvedUrl && normalizeBadgeKey(resolvedUrl) !== normalizeBadgeKey(source)) ||
			browserOwnsDownload(source) || isManifestFormat({ url: source })) return null;
		const format = mediaFormat(source, mime);
		return format?.kind === 'direct' ? [format] : null;
	}

	const INTERCEPT_MEDIA_EXT = /\.(mp4|mkv|webm|avi|mov|m4v|mp3|wav|flac|ogg|m4a|zip|rar|7z|tar|gz|bz2|pdf|png|jpe?g|gif|webp|svg|iso)(\?|#|$)/i;

	function isInterceptableMediaUrl(url) {
		try {
			const u = new URL(url);
			if (!/^https?:$/i.test(u.protocol)) return false;
			return INTERCEPT_MEDIA_EXT.test(u.pathname);
		} catch {
			return false;
		}
	}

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



	/**
	 * Map a raw media URL to something the backend / yt-dlp can fetch.
	 * Instagram feed cards play video via blob: — the real target is the post link
	 * (e.g. /p/DaL1ZkHiS29/), NOT location.href (which is just instagram.com/).
	 */
	function resolveDownloadUrl(raw, anchor) {
		if (!raw) return null;

		const resolved = activeSite?.resolveDownloadUrl?.(raw, anchor);
		if (resolved) return resolved;

		if (isBrowserOnlyUrl(raw)) {
			if (!isVideoHost(location.hostname)) return null;
			const post = anchor ? findPostUrl(anchor) : null;
			if (post) return post;
			const ytUrl = canonicalYoutubeUrl();
			if (ytUrl) return ytUrl;
			if (/\/(p|reel|tv)\//.test(location.pathname)) {
				return canonicalInstagramPostUrl(location.href) || location.href.split('?')[0];
			}
			return null;
		}

		if (!isHttpUrl(raw)) return null;
		const gh = resolveGithubListUrl(raw);
		if (gh) return gh;
		return raw;
	}

	/** Social / scrape pages need the format picker; direct file URLs do not. */
	function needsFormatPicker(url) {
		try {
			const u = new URL(url);
			if (/mediafire\.com/i.test(u.hostname) && /\/file\//i.test(u.pathname)) return true;
			if (!isVideoHost(u.hostname)) return false;
			if (FILE_EXT.test(u.pathname)) return false;
			if (/googlevideo\.com/i.test(u.hostname)) return false;
			return true;
		} catch {
			return false;
		}
	}

	/** Resolve right-click context menu media (blob/src) to a listable download URL. */
	function resolveContextMedia(srcUrl, mediaType) {
		let anchor = null;
		if (srcUrl) {
			for (const el of document.querySelectorAll('video, audio, img')) {
				const s = el.currentSrc || el.src || '';
				if (s === srcUrl) {
					anchor = el;
					break;
				}
			}
		}
		if (!anchor) {
			if (mediaType === 'video') {
				anchor = document.querySelector(
					'#movie_player video.html5-main-video, ytd-shorts #shorts-container video, video.html5-main-video, video'
				);
			} else if (mediaType === 'audio') {
				anchor = document.querySelector('audio');
			}
		}

		const rawUrl = srcUrl || anchor?.currentSrc || anchor?.src || '';
		let url = rawUrl ? resolveDownloadUrl(rawUrl, anchor) : null;

		if (!url && anchor && (anchor.tagName === 'VIDEO' || anchor.tagName === 'AUDIO')) {
			if (isYoutubeHost()) url = findYoutubeWatchUrl(anchor);
			else if (isInstagramHost()) url = ig?.resolveVideoPageUrl?.(anchor);
			else if (isDedicatedMediaPage()) url = location.href.split('#')[0];
		}

		const pageUrl = location.href.split('#')[0];
		const listUrl = url || (isHttpUrl(rawUrl) ? rawUrl : null);

		return {
			ok: !!listUrl,
			url: listUrl,
			pageUrl,
			needsFormatMenu: listUrl ? needsFormatPicker(listUrl) : false,
			directUrl: listUrl && !needsFormatPicker(listUrl) && isHttpUrl(listUrl) ? listUrl : undefined
		};
	}

	/** Canonical cache key — must match backend/background normalizeFormatUrl. */
	function normalizeBadgeKey(url) {
		return normalizeFormatUrl(url);
	}

	/** One badge per feed card / post — not per carousel slide or nested media node. */
	function findBadgeRoot(anchor) {
		if (!anchor?.closest) return anchor;

		const tag = anchor.tagName?.toLowerCase();
		if (tag === 'a') {
			const href = anchor.href || '';
			if (anchor.hasAttribute('download') || FILE_EXT.test(href)) {
				return anchor;
			}
		}

		if (yt?.isHost?.()) return yt.findBadgeRoot(anchor);
		const semantic = anchor.closest('article, [role="article"], [data-testid="tweet"]');
		if (semantic) return semantic;

		const siteRoot = activeSite?.findBadgeRoot?.(anchor);
		if (siteRoot) return siteRoot;

		if (isVideoHost(location.hostname)) {
			let node = anchor;
			let candidate = anchor;
			for (let i = 0; i < 18 && node; i++) {
				const postLinks = node.querySelectorAll?.('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
				if (postLinks?.length >= 1) candidate = node;
				if (postLinks?.length === 1 && node.offsetHeight > 80) return node;
				node = node.parentElement;
			}
			return candidate;
		}

		return anchor;
	}

	const host = document.createElement('div');
	host.id = 'veloce-host';
	document.getElementById(host.id)?.remove();
	document.documentElement.appendChild(host);
	const shadow = host.attachShadow({ mode: 'closed' });

	const style = document.createElement('style');
	style.textContent = `
		:host {
			all: initial;
			position: fixed !important;
			inset: 0 !important;
			width: 100vw !important;
			height: 100vh !important;
			z-index: 2147483647 !important;
			pointer-events: none !important;
			overflow: visible !important;
		}
		* { box-sizing: border-box; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; }
		.badge {
			position: fixed;
			z-index: 2147483647;
			pointer-events: auto;
			display: flex;
			align-items: center;
			gap: 4px;
			padding: 3px 8px;
			background: #001833;
			color: #ffffff;
			border: 1px solid #ffffff;
			font-size: 11px;
			font-weight: 600;
			letter-spacing: 0.02em;
			cursor: pointer;
			user-select: none;
			line-height: 1.2;
			white-space: nowrap;
			box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
		}
		.badge:hover { background: #002a55; }
		@media (hover: hover) and (pointer: fine) {
			.badge--targeted-only:not(.badge--targeted):not(.badge--menu-open):not(:focus-within) {
				opacity: 0;
				pointer-events: none;
				animation: none;
			}
		}
		.badge-loading {
			opacity: 0.7;
			animation: veloce-pulse 1.2s ease-in-out infinite;
		}
		@keyframes veloce-pulse {
			0%, 100% { opacity: 0.7; box-shadow: 0 2px 8px rgba(0,0,0,0.45); }
			50% { opacity: 1; box-shadow: 0 2px 14px rgba(0, 255, 157, 0.25); }
		}
		.badge-ready { opacity: 1; }
		.badge-ready::after {
			content: '';
			width: 5px;
			height: 5px;
			background: #7ec8ff;
			margin-left: 2px;
		}
		.badge svg { width: 12px; height: 12px; flex-shrink: 0; }
		.badge-close {
			position: absolute;
			top: -6px;
			right: -6px;
			width: 16px;
			height: 16px;
			border-radius: 50%;
			background: #c0392b;
			color: #fff;
			border: 1px solid #fff;
			font-size: 10px;
			font-weight: 700;
			line-height: 1;
			padding: 0;
			display: flex;
			align-items: center;
			justify-content: center;
			cursor: pointer;
			pointer-events: auto;
			box-shadow: 0 1px 4px rgba(0,0,0,.4);
			z-index: 1;
		}
		.badge-close:hover { background: #e74c3c; }
		.badge--in-player {
			clip-path: inset(0);
		}
		.badge--in-player .badge-close {
			position: static;
			order: 1;
			flex: 0 0 16px;
			box-shadow: none;
		}
		.menu {
			position: fixed;
			z-index: 2147483647;
			pointer-events: auto;
			min-width: 220px;
			max-width: min(320px, calc(100vw - 16px));
			max-height: min(280px, calc(100vh - 16px));
			overflow-y: auto;
			overflow-wrap: anywhere;
			background: #001833;
			color: #ffffff;
			border: 1px solid #ffffff;
		}
		.menu-title {
			padding: 8px 10px;
			font-size: 10px;
			font-weight: 700;
			text-transform: uppercase;
			letter-spacing: 0.08em;
			border-bottom: 1px solid rgba(255,255,255,0.25);
		}
		.menu-item {
			display: block;
			width: 100%;
			padding: 8px 10px;
			background: transparent;
			color: #ffffff;
			border: none;
			border-bottom: 1px solid rgba(255,255,255,0.12);
			text-align: left;
			font-size: 12px;
			cursor: pointer;
		}
		.menu-item:hover { background: #002a55; }
		.menu-item:last-child { border-bottom: none; }
		.menu-item-playlist {
			font-weight: 600;
			background: rgba(0, 255, 157, 0.08);
			border-bottom: 1px solid rgba(0, 255, 157, 0.25);
		}
		.menu-item-playlist:hover { background: rgba(0, 255, 157, 0.16); }
		.menu-item-recommended { font-weight: 600; }
		.menu-status {
			padding: 10px;
			font-size: 11px;
			color: rgba(255,255,255,0.75);
			line-height: 1.4;
		}
		.menu-loading {
			display: flex;
			align-items: center;
			gap: 8px;
		}
		.menu-spinner {
			width: 12px;
			height: 12px;
			flex-shrink: 0;
			border: 2px solid rgba(255,255,255,0.25);
			border-top-color: #ffffff;
			animation: veloce-spin 0.65s linear infinite;
		}
		@keyframes veloce-spin {
			to { transform: rotate(360deg); }
		}
		.menu-close {
			display: block;
			width: 100%;
			padding: 6px 10px;
			background: #000d1f;
			color: rgba(255,255,255,0.7);
			border: none;
			border-top: 1px solid rgba(255,255,255,0.25);
			font-size: 10px;
			cursor: pointer;
			text-align: center;
		}
		.batch-review {
			width: min(450px, calc(100vw - 24px));
			max-width: none;
			max-height: min(560px, calc(100vh - 24px));
			display: flex;
			flex-direction: column;
		}
		.batch-review-list {
			min-height: 0;
			overflow-y: auto;
			padding: 0 10px 8px;
			font-size: 12px;
		}
		.batch-review-list h3 { margin: 8px 0 3px; font-size: 12px; }
		.batch-review-list ul { margin: 0; padding: 0 0 0 20px; }
		.batch-review-list li { padding: 2px 0; }
		.batch-review-range { margin: 0 10px 6px; padding: 5px; font-size: 12px; }
		.batch-review-range label { display: block; padding: 3px; cursor: pointer; }
		.batch-review button:disabled { opacity: 0.5; cursor: default; }
		.batch-review-field { display: grid; gap: 5px; padding: 6px 10px; font-size: 12px; }
		.batch-review-field[hidden] { display: none; }
		.batch-review-field input, .batch-review-field select {
			box-sizing: border-box;
			min-width: 0;
			width: 100%;
			padding: 6px;
			font: inherit;
			color: #fff;
			background: #000d1f;
			border: 1px solid rgba(255,255,255,0.5);
		}
		.batch-review-footer { display: flex; }
		.batch-review-path {
			margin: 4px 0;
			padding: 4px 8px;
			border: 0;
			background: transparent;
			color: inherit;
			font: inherit;
			text-decoration: underline;
			text-align: left;
			overflow-wrap: anywhere;
			cursor: pointer;
		}
	`;
	shadow.appendChild(style);

	// Entry-capped Map / Set. On a long infinite-scroll session these otherwise grow
	// one entry per video/post ever seen and never shrink (localFormatCache holds
	// format arrays; prefetchStarted / dismissedBadges hold URL keys). FIFO-evict
	// the oldest on overflow — a re-prefetch or a re-shown dismissed badge after
	// hundreds of items is harmless.
	class BoundedMap extends Map {
		constructor(cap) { super(); this._cap = cap; }
		set(k, v) {
			if (!this.has(k) && this.size >= this._cap) {
				const o = this.keys().next().value;
				if (o !== undefined) this.delete(o);
			}
			return super.set(k, v);
		}
	}
	class BoundedSet extends Set {
		constructor(cap) { super(); this._cap = cap; }
		add(v) {
			if (!this.has(v) && this.size >= this._cap) {
				const o = this.values().next().value;
				if (o !== undefined) this.delete(o);
			}
			return super.add(v);
		}
	}

	const badges = new Map(); // badgeKey -> { el, anchor, root, rawUrl, resolvedUrl, labelEl }
	const badgeKeys = new Set();
	const localFormatCache = new BoundedMap(200);
	const prefetchStarted = new BoundedSet(400);
	const MAX_PREFETCH_BATCH = 8;
	const BADGE_MARGIN_PX = 200;
	/** Prefetch uses same margin as badges — start loading formats when the badge appears. */
	const PREFETCH_MARGIN_PX = BADGE_MARGIN_PX;
	const SCANNED_ATTR = 'data-veloce-scanned';
	const WATCH_ATTR = 'data-veloce-watch';
	let openMenu = null;
	let openMenuBadge = null;
	let pendingMenuUrl = null;
	let pendingMenuEpoch = 0;
	let menuEpoch = 0;
	let passingToBrowser = false;
	const nativeDownloadChoices = new WeakMap();
	let activeDriveReview = null;
	/** User dismissed badge for this URL — do not recreate until navigation/video change. */
	const dismissedBadges = new BoundedSet(400);
	// Link handlers must decide synchronously, before the browser starts a download.
	let coordinatorOnline = false;
	/** Whether the popup intercept toggle is enabled. */
	let interceptEnabled = true;
	/** Only the active tab in the focused window may show badges or prefetch. */
	let isForegroundTab = false;
	let suspendTimer = null;
	let scanTimer = null;
	let pendingMutations = [];
	let captureObserver = null;

	function captureActive() {
		return !extensionDead && interceptEnabled && isForegroundTab && !document.hidden;
	}

	function stopCaptureObservation() {
		captureObserver?.disconnect();
		clearTimeout(scanTimer);
		scanTimer = null;
		pendingMutations = [];
	}

	function suspendCapture() {
		stopCaptureObservation();
		activeSite?.disconnect?.();
		activeSite?.reset?.();
		setNetworkCapture(false);
		closeMenu();
		for (const key of [...badgeKeys]) removeBadge(key);
		for (const el of watchedElements) {
			try { mediaIo.unobserve(el); } catch { /* ignore */ }
			el.removeAttribute(WATCH_ATTR);
			el.removeAttribute(SCANNED_ATTR);
		}
		watchedElements.clear();
		resetScanStateDeep(document.documentElement);
	}

	function resumeCapture() {
		if (!captureActive()) return;
		observeRoot(document.documentElement);
		setNetworkCapture(capturesNetworkMedia());
		scan();
	}

	function capturesNetworkMedia() {
		return activeSite?.id === 'catchall' || activeSite?.capturesNetworkMedia?.() === true;
	}

	function observeRoot(root) {
		captureObserver?.observe(root, {
			childList: true,
			subtree: true,
			attributes: capturesNetworkMedia() || ['mediafire', 'opendrive', 'anikoto', 'googledrive', 'tiktok'].includes(activeSite?.id),
			...(capturesNetworkMedia() ? { attributeFilter: ['src', 'href', 'download', 'type'] } : {}),
			...(activeSite?.id === 'tiktok' ? { attributeFilter: ['href', 'src'] } : {}),
			...(mf?.isHost?.() ? { attributeFilter: ['href', 'hidden', 'style', 'class'] } : {}),
			...(od?.isHost?.() ? { attributeFilter: ['src'] } : {}),
			...(anikoto?.isHost() ? { attributeFilter: ['src'] } : {}),
			...(gd?.isHost?.() ? { attributeFilter: ['aria-label', 'data-tooltip', 'aria-disabled', 'disabled', 'src'] } : {})
		});
	}

	function syncForegroundState(active) {
		const was = isForegroundTab;
		if (suspendTimer) {
			clearTimeout(suspendTimer);
			suspendTimer = null;
		}
		if (active === true) {
			isForegroundTab = true;
			if (!was) resumeCapture();
			return;
		}
		if (document.hidden) return;
		// Debounce suspend — SW may broadcast before tab id is ready.
		suspendTimer = setTimeout(() => {
			suspendTimer = null;
			if (document.hidden) return;
			isForegroundTab = false;
			suspendCapture();
		}, 450);
	}

	if (typeof chrome !== 'undefined' && chrome.storage?.local) {
		try {
			chrome.storage.local.get(['veloce_connected', 'veloce_intercept'], (r) => {
				if (chrome.runtime.lastError && isExtensionInvalidatedError(chrome.runtime.lastError)) {
					markExtensionDead(chrome.runtime.lastError);
					return;
				}
				coordinatorOnline = r.veloce_connected === true;
				interceptEnabled = r.veloce_intercept !== false;
				coordinatorStateReady = true;
				syncInjectCoordinatorState();
			});
			chrome.storage.onChanged?.addListener((changes, area) => {
				if (extensionDead) return;
				if (area === 'local') {
					if (changes.veloce_connected) {
						coordinatorOnline = changes.veloce_connected.newValue === true;
						syncInjectCoordinatorState();
					}
					if (changes.veloce_intercept) {
						const enabled = changes.veloce_intercept.newValue !== false;
						interceptEnabled = enabled;
						if (enabled) resumeCapture();
						else suspendCapture();
					}
				}
			});
		} catch (e) {
			if (isExtensionInvalidatedError(e)) markExtensionDead(e);
		}
	}

	function requestForegroundState() {
		if (document.hidden) return;
		safeSendMessage({ type: 'VELOCE_AM_I_FOREGROUND' }, (response) => {
			if (response && !document.hidden) syncForegroundState(response.active === true);
		});
	}

	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') {
			requestForegroundState();
		} else {
			isForegroundTab = false;
			suspendCapture();
		}
	});
	window.addEventListener('pageshow', requestForegroundState);
	window.addEventListener('focus', requestForegroundState);
	teardownFns.push(() => {
		window.removeEventListener('pageshow', requestForegroundState);
		window.removeEventListener('focus', requestForegroundState);
	});

	function markBadgeReady(badgeKey) {
		const entry = badges.get(badgeKey);
		if (!entry) return;
		entry.el.classList.remove('badge-loading');
		entry.el.classList.add('badge-ready');
		if (entry.labelEl) entry.labelEl.textContent = 'Veloce';
	}

	function storeFormats(url, formats) {
		if (!formats?.length) return;
		const key = normalizeBadgeKey(url);
		localFormatCache.set(key, formats);
		markBadgeReady(key);
	}

	function isNearViewport(el, margin = BADGE_MARGIN_PX) {
		if (!el?.getBoundingClientRect) return false;
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0 && r.bottom > -margin && r.top < window.innerHeight + margin;
	}

	function isSocialFeedPage() {
		if (!isVideoHost(location.hostname)) return false;
		if (isDedicatedMediaPage()) return false;
		return !/\/(p|reel|tv)\/[^/?#]+/.test(location.pathname);
	}

	function isDedicatedMediaPage() {
		if (!isVideoHost(location.hostname) && !/mediafire\.com/i.test(location.hostname)) return false;
		if (/mediafire\.com/i.test(location.hostname) && /\/file\/[^/]+\/[^/]+/i.test(location.pathname)) {
			return true;
		}
		if (isYoutubeWatchPage()) return true;
		if (/youtu\.be/i.test(location.hostname) && location.pathname.length > 1) return true;
		if (isInstagramHost() && isInstagramStoriesPage()) return true;
		return /\/(p|reel|tv)\/[^/?#]+/.test(location.pathname);
	}

	function shouldBadgeMediaElement(el) {
		return activeSite?.shouldBadgeElement?.(el) !== false;
	}

	/** Primary modal player — largest visible video dialog (main reel, not DM sidebar). */
	function findMediaOverlay() {
		let best = null;
		let bestArea = 0;
		for (const d of document.querySelectorAll('[role="dialog"], [aria-modal="true"]')) {
			try {
				const st = getComputedStyle(d);
				if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
			} catch { /* ignore */ }
			const dr = d.getBoundingClientRect();
			if (dr.width < 160 || dr.height < 160) continue;
			const video = d.querySelector('video');
			if (!video) continue;
			const vis = visibleMediaRect(video) || clipRectToViewport(video.getBoundingClientRect());
			if (!vis || vis.width < 80 || vis.height < 80) continue;
			const area = vis.width * vis.height;
			if (area > bestArea) {
				bestArea = area;
				best = d;
			}
		}
		return best;
	}

	/**
	 * Painted video/audio bounds inside the element box (object-fit letterboxing).
	 * Instagram reel players often use a viewport-sized <video> with pillarboxed content.
	 */
	function visibleMediaRect(el) {
		if (!el?.getBoundingClientRect) return null;
		const box = el.getBoundingClientRect();
		if (box.width <= 0 || box.height <= 0) return null;

		const tag = el.tagName?.toLowerCase();
		if (tag !== 'video' && tag !== 'audio') {
			return clipRectToViewport(box);
		}

		const vw = el.videoWidth;
		const vh = el.videoHeight;
		if (!vw || !vh) {
			// Full-viewport element before metadata — don't pin badge to window corner yet.
			if (box.width >= window.innerWidth * 0.9 && box.height >= window.innerHeight * 0.5) {
				return null;
			}
			return clipRectToViewport(box);
		}

		let fit = 'contain';
		try {
			fit = getComputedStyle(el).objectFit || 'contain';
		} catch { /* ignore */ }

		const cw = box.width;
		const ch = box.height;
		let rw = cw;
		let rh = ch;
		let ox = 0;
		let oy = 0;

		if (fit === 'fill') {
			// use full box
		} else if (fit === 'cover') {
			// cropped to fill — badge on element box is fine
		} else if (fit === 'none') {
			rw = Math.min(vw, cw);
			rh = Math.min(vh, ch);
			ox = (cw - rw) / 2;
			oy = (ch - rh) / 2;
		} else {
			// contain / scale-down
			const arEl = cw / ch;
			const arVid = vw / vh;
			if (arVid > arEl) {
				rw = cw;
				rh = cw / arVid;
				ox = 0;
				oy = (ch - rh) / 2;
			} else {
				rh = ch;
				rw = ch * arVid;
				ox = (cw - rw) / 2;
				oy = 0;
			}
		}

		return clipRectToViewport({
			left: box.left + ox,
			top: box.top + oy,
			right: box.left + ox + rw,
			bottom: box.top + oy + rh,
			width: rw,
			height: rh
		});
	}

	function mediaDisplayScore(el) {
		const vis = visibleMediaRect(el);
		return vis ? vis.width * vis.height : 0;
	}

	function clipRectToViewport(rect) {
		if (!rect || rect.width <= 0 || rect.height <= 0) return null;
		const left = Math.max(rect.left, 0);
		const top = Math.max(rect.top, 0);
		const right = Math.min(rect.right, window.innerWidth);
		const bottom = Math.min(rect.bottom, window.innerHeight);
		if (right - left < 24 || bottom - top < 16) return null;
		return { left, top, right, bottom, width: right - left, height: bottom - top };
	}

	function mediaVisibleRect(el) {
		return visibleMediaRect(el) || clipRectToViewport(el.getBoundingClientRect());
	}

	function isPlayerAnchor(element) {
		return /^(?:VIDEO|AUDIO|IFRAME)$/.test(element?.tagName ?? '') ||
			activeSite?.isPlayerPlaceholder?.(element) === true;
	}

	function* playerClippingAncestors(element) {
		for (let parent = element.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
			const { overflowX, overflowY } = getComputedStyle(parent);
			if (overflowX !== 'visible' || overflowY !== 'visible') yield { parent, overflowX, overflowY };
		}
	}

	function visiblePlayerRect(element) {
		if (!isPlayerAnchor(element) || !element.isConnected) return null;
		const style = getComputedStyle(element);
		if (style.visibility !== 'visible' || style.display === 'none') return null;
		const rect = mediaVisibleRect(element);
		if (!rect) return null;

		let { left, top, right, bottom } = rect;
		// Fixed-position badges sit outside the player's DOM subtree, so apply
		// the clipping that the player's own scroll containers would apply.
		for (const { parent, overflowX, overflowY } of playerClippingAncestors(element)) {
			const box = parent.getBoundingClientRect();
			const scaleX = parent.offsetWidth ? box.width / parent.offsetWidth : 1;
			const scaleY = parent.offsetHeight ? box.height / parent.offsetHeight : 1;
			const clipLeft = box.left + parent.clientLeft * scaleX;
			const clipTop = box.top + parent.clientTop * scaleY;
			if (overflowX !== 'visible') {
				left = Math.max(left, clipLeft);
				right = Math.min(right, clipLeft + parent.clientWidth * scaleX);
			}
			if (overflowY !== 'visible') {
				top = Math.max(top, clipTop);
				bottom = Math.min(bottom, clipTop + parent.clientHeight * scaleY);
			}
		}
		return clipRectToViewport({ left, top, right, bottom, width: right - left, height: bottom - top });
	}

	function hitTestMedia(el, cx, cy) {
		if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) return false;
		let hit = document.elementFromPoint(cx, cy);
		const root = findBadgeRoot(el);
		for (let i = 0; i < 14 && hit; i++) {
			if (hit === el || el.contains(hit)) return true;
			if (root && (hit === root || root.contains(hit))) return true;
			if (hit.id === 'veloce-host') break;
			hit = hit.parentElement;
		}
		return false;
	}

	/** True when the element is the media the user is actually looking at (not feed behind a modal). */
	function isElementForeground(el, cachedOverlay) {
		if (!el?.isConnected) return false;

		const siteFg = activeSite?.isElementForeground?.(el);
		if (siteFg != null) return siteFg;

		const tag = el.tagName?.toLowerCase();
		if (!isPlayerAnchor(el) && tag !== 'a') return false;

		const overlay = cachedOverlay !== undefined ? cachedOverlay : findMediaOverlay();
		if (overlay) {
			if (!overlay.contains(el)) return false;
		} else if (isSocialFeedPage()) {
			if (!isNearViewport(el, 0)) return false;
		}

		const vis = isPlayerAnchor(el) ? visiblePlayerRect(el) : mediaVisibleRect(el);
		const minSize = tag === 'a' && (el.hasAttribute('download') || FILE_EXT.test(el.href)) ? 12 : 48;
		if (!vis || vis.width < minSize || vis.height < minSize) return false;

		if (isDedicatedMediaPage() && !overlay) return true;

		// Modal player: visible in-viewport video inside the dialog counts as foreground.
		if (overlay && overlay.contains(el)) return true;

		// Feed tiles: hit-test when possible; fall back to visible size (IG/TikTok overlays block center).
		if (isSocialFeedPage()) {
			return vis.width >= 64 && vis.height >= 64;
		}
		const points = [
			[vis.left + vis.width * 0.5, vis.top + vis.height * 0.38],
			[vis.left + vis.width * 0.82, vis.top + vis.height * 0.18],
			[vis.left + vis.width * 0.18, vis.top + vis.height * 0.22]
		];
		for (const [cx, cy] of points) {
			if (hitTestMedia(el, cx, cy)) return true;
		}
		return false;
	}

	function shouldReanchorBadge(entry, newAnchor) {
		if (!newAnchor?.isConnected) return false;
		if (!entry.anchor?.isConnected) return true;
		if (!isElementForeground(newAnchor)) return false;
		if (entry.anchor === document.documentElement || (isPlayerAnchor(newAnchor) && !isPlayerAnchor(entry.anchor))) return true;
		const newScore = mediaDisplayScore(newAnchor);
		const oldScore = mediaDisplayScore(entry.anchor);
		if (newScore > oldScore * 1.15) return true;
		if (isElementForeground(newAnchor) && !isElementForeground(entry.anchor)) return true;
		const overlay = findMediaOverlay();
		if (overlay && overlay.contains(newAnchor) && !overlay.contains(entry.anchor)) return true;
		return false;
	}

	/** Drop badges tied to feed tiles when a modal/overlay player is open. */
	function cullBackgroundBadges(cachedOverlay) {
		const overlay = cachedOverlay !== undefined ? cachedOverlay : findMediaOverlay();
		for (const [key, entry] of [...badges]) {
			if (!overlay && keepsYoutubeFeedBadge(entry)) continue;
			if (!entry.anchor?.isConnected) {
				removeBadge(key);
				continue;
			}
			const keepOnOverlay = ig?.shouldCullOnOverlay?.() === false;
			if (overlay && !overlay.contains(entry.anchor) && !keepOnOverlay) {
				removeBadge(key);
				continue;
			}
			if (!isElementForeground(entry.anchor, overlay)) {
				entry.el.style.visibility = 'hidden';
			} else {
				entry.el.style.visibility = 'visible';
			}
		}
	}

	function eagerPrefetch(url) {
		prefetchPageUrls([{ url, priority: true }]);
	}

	function shouldPrefetchUrl(url) {
		return activeSite?.shouldPrefetchUrl?.(url) !== false;
	}

	/** Site-specific prefetch policy for badges that are placed automatically. */
	function shouldStartPrefetch(resolvedUrl, anchor) {
		if (!shouldPrefetchUrl(resolvedUrl)) return false;
		const decision = activeSite?.shouldStartPrefetch?.(resolvedUrl, anchor);
		if (decision != null) return decision;
		return isNearViewport(anchor, PREFETCH_MARGIN_PX);
	}

	function cardViewportScore(card) {
		const r = card?.getBoundingClientRect?.();
		if (!r) return Infinity;
		const cardCy = r.top + r.height / 2;
		return Math.abs(cardCy - window.innerHeight / 2);
	}

	/** Queue format fetch — skips when tab hidden; caps batch size. */
	function prefetchPageUrls(entries) {
		if (!captureActive() || document.hidden) return;
		const sorted = [...entries].sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0));
		const batch = [];
		for (const { url, priority } of sorted) {
			if (!shouldPrefetchUrl(url)) continue;
			const key = normalizeBadgeKey(url);
			if (localFormatCache.has(key) || prefetchStarted.has(key)) continue;
			if (batch.length >= MAX_PREFETCH_BATCH) break;
			prefetchStarted.add(key);
			batch.push({ url, priority: !!priority });
		}
		if (!batch.length) return;
		safeSendMessage({ type: 'VELOCE_PREFETCH_BATCH', urls: batch });
	}

	/**
	 * Focus prefetch on active (+ optional previous) URLs; drop other queued prefetches.
	 * Used by Instagram Reels and YouTube watch SPA navigation.
	 */
	function setPrefetchFocus(activeUrl, previousUrl) {
		if (!captureActive() || document.hidden) return;
		const activeKey = activeUrl ? normalizeBadgeKey(activeUrl) : '';
		const previousKey = previousUrl ? normalizeBadgeKey(previousUrl) : '';
		const keep = new Set([activeKey, previousKey].filter(Boolean));

		for (const key of [...prefetchStarted]) {
			if (!keep.has(key)) prefetchStarted.delete(key);
		}

		if (activeUrl && shouldPrefetchUrl(activeUrl)) {
			eagerPrefetch(activeUrl);
		}
		if (previousUrl && previousKey !== activeKey && shouldPrefetchUrl(previousUrl)) {
			prefetchPageUrls([{ url: previousUrl, priority: false }]);
		}

		safeSendMessage({ type: 'VELOCE_PREFETCH_FOCUS', keep: [...keep] });
	}

	function interceptLog(step, detail) {
		const ts = new Date().toISOString();
		const prefix = `[Veloce intercept][page] ${ts}`;
		if (detail !== undefined) console.log(prefix, step, detail);
		else console.log(prefix, step);
		try {
			safeSendMessage({ type: 'VELOCE_INTERCEPT_LOG', step: `[page] ${step}`, detail }, () => {});
		} catch { /* ignore */ }
	}

	let coordinatorStateReady = false;

	function syncInjectCoordinatorState() {
		// Avoid flashing offline to page hook before chrome.storage.local has loaded.
		if (!coordinatorStateReady && !coordinatorOnline) return;
		if (syncInjectCoordinatorState.lastOnline === coordinatorOnline) return;
		syncInjectCoordinatorState.lastOnline = coordinatorOnline;
		try {
			document.documentElement?.setAttribute('data-veloce-coordinator', coordinatorOnline ? '1' : '0');
			window.postMessage({
				source: 'veloce-extension',
				type: 'VELOCE_COORDINATOR',
				online: coordinatorOnline
			}, '*');
			interceptLog('coordinator → page hook', { online: coordinatorOnline });
		} catch { /* ignore */ }
	}
	syncInjectCoordinatorState.lastOnline = null;

	function setNetworkCapture(active) {
		document.documentElement?.toggleAttribute('data-veloce-capture-media', active);
	}

	function setupInjectBridge() {
		window.addEventListener('message', (e) => {
			if (e.source !== window || !e.data) return;
			const data = e.data;
			if (data.source === 'veloce-page-hook' && data.type === 'VELOCE_HOOK_LOG') {
				if (data.important) interceptLog(`page hook: ${data.step}`, data.detail);
				return;
			}
			if (data.source === 'veloce-page-hook' && data.type === 'VELOCE_MEDIA_RESOURCE' && captureActive()) {
				activeSite?.receiveResource?.(data.url, data.mime);
				return;
			}
			if (data.source === 'veloce-page-hook' && data.type === 'VELOCE_DOWNLOAD_LINKS') {
				omni?.onDownloadLinksMessage?.(data);
				return;
			}
		});
	}

	document.addEventListener('veloce-download-request', (event) => {
		const { href, download, target, rel, referrerPolicy } = event.detail || {};
		if (passingToBrowser || !captureActive() || !coordinatorOnline || !extensionAlive() || !isHttpUrl(href) || browserOwnsDownload(href)) return;
		if (!omni?.handleInterceptRequest?.({ href, download, target, rel, referrerPolicy })) {
			const link = { href, getAttribute: (name) => name === 'download' ? download : null };
			const formats = formatsFromDownloadAnchor(link);
			if (!formats?.length) return;
			openFormatMenu(location.href.split('#')[0], document.body, document.body, formats, { href, download, target, rel, referrerPolicy });
		}
		event.preventDefault();
	});

	setupInjectBridge();

	if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
		chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
			if (msg.type === 'VELOCE_DRIVE_REVIEW' && activeDriveReview?.id === msg.reviewId) {
				activeDriveReview.finish(msg.error);
			}
			if (msg.type === 'VELOCE_INTERCEPT_OPEN_MENU') {
				const listUrl = msg.listUrl || msg.url || msg.pageUrl || msg.interceptUrl;
				const pageUrl = msg.pageUrl || location.href.split('#')[0];
				const interceptUrl = msg.interceptUrl || msg.url;
				interceptLog('format menu requested', {
					listUrl,
					pageUrl,
					interceptUrl,
					fileName: msg.fileName
				});
				if (!listUrl) {
					interceptLog('abort — no list url');
					return;
				}
				const anchor = document.querySelector('video, audio') || document.body;
				const badge = host || anchor;
				const preloaded = Array.isArray(msg.preloadedFormats) && msg.preloadedFormats.length
					? msg.preloadedFormats
					: (msg.interceptUrl && msg.fileName
						? formatsFromDownloadAnchor({ href: msg.interceptUrl, getAttribute: (k) => (k === 'download' ? msg.fileName : null) })
						: null);
				openFormatMenu(listUrl, anchor, badge, preloaded || undefined);
				interceptLog('format menu shown — pick a format to download');
			}
			if (msg.type === 'VELOCE_RESOLVE_CONTEXT_MEDIA') {
				sendResponse(resolveContextMedia(msg.srcUrl, msg.mediaType));
				return false;
			}
			if (msg.type === 'VELOCE_FETCH_BLOB' && msg.url) {
				(async () => {
					try {
						const res = await fetch(msg.url);
						if (!res.ok) throw new Error(`HTTP ${res.status}`);
						const blob = await res.blob();
						const buf = await blob.arrayBuffer();
						const bytes = new Uint8Array(buf);
						let binary = '';
						const chunk = 8192;
						for (let i = 0; i < bytes.length; i += chunk) {
							binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
						}
						sendResponse({
							ok: true,
							base64: btoa(binary),
							mime: blob.type || 'application/octet-stream',
							size: bytes.length
						});
					} catch (e) {
						sendResponse({ ok: false, error: String(e) });
					}
				})();
				return true;
			}
			if (msg.type === 'VELOCE_CONTENT_READY') {
				sendResponse(extensionAlive());
				return false;
			}
			if (msg.type === 'VELOCE_FOREGROUND_STATE') {
				syncForegroundState(msg.active === true);
			}
			if (msg.type === 'VELOCE_STATE') {
				coordinatorOnline = msg.connected === true;
				syncInjectCoordinatorState();
			}
			if (msg.type === 'VELOCE_FORMATS_READY' && msg.url && msg.formats?.length) {
				interceptLog('prefetch ready (background)', { url: msg.url, count: msg.formats.length });
				storeFormats(msg.url, msg.formats);
				const key = normalizeBadgeKey(msg.url);
				if (openMenu && pendingMenuUrl === key && pendingMenuEpoch === menuEpoch) {
					const closeBtn = openMenu.querySelector('.menu-close');
					const loading = openMenu.querySelector('.menu-loading');
					if (loading) loading.remove();
					showFormatsInMenu(openMenu, closeBtn, msg.formats, msg.url, null);
					pendingMenuUrl = null;
				}
			}
			if (msg.type === 'VELOCE_FORMATS_FAILED' && msg.url) {
				interceptLog('prefetch failed (background)', { url: msg.url, prefetch: msg.prefetch });
				prefetchStarted.delete(normalizeBadgeKey(msg.url));
			}
			if (msg.type === 'VELOCE_DOWNLOAD_FEEDBACK' && typeof msg.message === 'string') {
				showVeloceToast(msg.message, msg.isError === true);
			}
			if (msg.type === 'VELOCE_DOWNLOAD_CANCELLED') {
				interceptLog('download cancelled', { fileName: msg.fileName });
				showVeloceToast(`Veloce: cancelled ${msg.fileName || 'download'}`, true);
			}
		});
	}


	function isDismissedBadge(key) {
		return dismissedBadges.has(normalizeBadgeKey(key));
	}

	function clickTargetsVeloceUi(e) {
		const path = e.composedPath();
		return path.some((n) => n?.id === 'veloce-host' || n?.classList?.contains?.('veloce'));
	}

	function dismissBadge(key, anchor) {
		const badgeKey = normalizeBadgeKey(key);
		dismissedBadges.add(badgeKey);
		const entry = badges.get(badgeKey);
		removeBadge(badgeKey);
		const nodes = new Set();
		if (anchor) nodes.add(anchor);
		if (entry?.anchor) nodes.add(entry.anchor);
		if (entry?.root) nodes.add(entry.root);
		const article = (entry?.anchor || anchor)?.closest?.('article');
		if (article) nodes.add(article);
		for (const node of nodes) {
			if (!node?.isConnected) continue;
			node.removeAttribute(WATCH_ATTR);
			node.removeAttribute(SCANNED_ATTR);
			node.removeAttribute?.(CARD_WATCH_ATTR);
			try { mediaIo.unobserve(node); } catch { /* ignore */ }
				watchedElements.delete(node);
			try { igCardIo.unobserve(node); } catch { /* ignore */ }
			node.querySelectorAll?.('video, audio, a[href]').forEach((child) => {
				child.removeAttribute(SCANNED_ATTR);
				child.removeAttribute(WATCH_ATTR);
				try { mediaIo.unobserve(child); } catch { /* ignore */ }
			});
		}
		interceptLog('badge dismissed (session)', { badgeKey });
	}

	/** Shared guard for site handlers — returns false when user dismissed or badge already exists. */
	function shouldAttemptBadge(urlKey, el) {
		const key = normalizeBadgeKey(urlKey);
		if (isDismissedBadge(key)) return false;
		if (el?.getAttribute?.(SCANNED_ATTR)) {
			if (badges.has(key)) return false;
			el.removeAttribute(SCANNED_ATTR);
		}
		return true;
	}

	function useNativeDownload(link) {
		const anchor = document.createElement('a');
		anchor.href = link.href;
		if (link.download != null) anchor.setAttribute('download', link.download);
		if (link.target) anchor.target = link.target;
		if (link.rel) anchor.rel = link.rel;
		if (link.referrerPolicy) anchor.referrerPolicy = link.referrerPolicy;
		passingToBrowser = true;
		try {
			anchor.click();
		} finally {
			passingToBrowser = false;
		}
	}

	function closeMenu() {
		activeDriveReview = null;
		menuEpoch++;
		openMenuBadge?.classList.remove('badge--menu-open');
		openMenuBadge = null;
		openMenu?.remove();
		openMenu = null;
		pendingMenuUrl = null;
		pendingMenuEpoch = 0;
	}

	function keepMenuBadgeVisible(badge) {
		if (!badge?.classList.contains('badge--targeted-only')) return;
		openMenuBadge = badge;
		badge.classList.add('badge--menu-open');
	}

	document.addEventListener('click', (event) => {
		if (!openMenu || clickTargetsVeloceUi(event)) return;
		// Anikoto can select a player server while its quality review is open.
		if (!event.isTrusted && openMenu.classList.contains('batch-review')) return;
		closeMenu();
		event.preventDefault();
		event.stopImmediatePropagation();
	}, true);

	document.addEventListener('keydown', (event) => {
		if (!openMenu || event.key !== 'Escape') return;
		closeMenu();
		event.preventDefault();
		event.stopImmediatePropagation();
	}, true);

	function iconSvg() {
		const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		s.setAttribute('viewBox', '0 0 24 24');
		s.setAttribute('fill', 'none');
		s.setAttribute('stroke', 'currentColor');
		s.setAttribute('stroke-width', '2.5');
		const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		p.setAttribute('d', 'M12 3v12m0 0l4-4m-4 4l-4-4M4 19h16');
		s.appendChild(p);
		return s;
	}

	function removeBadge(key) {
		const entry = badges.get(key);
		if (!entry) return;
		if (entry === hoveredYoutubeBadge) targetYoutubeBadge(undefined);
		entry.el.remove();
		badges.delete(key);
		badgeKeys.delete(key);
		releaseBadgeBounds(entry);
	}

	function pruneBadges() {
		for (const [key, entry] of badges) {
			if (!entry.root?.isConnected) removeBadge(key);
		}
	}

	let badgeLayoutQueued = false;
	const observedBadgeBounds = new Map();
	const badgeResizeObserver = new ResizeObserver(scheduleBadgeLayout);
	teardownFns.push(() => badgeResizeObserver.disconnect());

	function observeBadgeBounds(entry) {
		if (!isPlayerAnchor(entry.anchor)) return;
		entry.observedBounds = [entry.anchor, ...Array.from(playerClippingAncestors(entry.anchor), ({ parent }) => parent)];
		for (const element of entry.observedBounds) {
			const count = observedBadgeBounds.get(element) ?? 0;
			if (count === 0) badgeResizeObserver.observe(element);
			observedBadgeBounds.set(element, count + 1);
		}
	}

	function releaseBadgeBounds(entry) {
		for (const element of entry.observedBounds ?? []) {
			const count = observedBadgeBounds.get(element);
			if (count === 1) {
				badgeResizeObserver.unobserve(element);
				observedBadgeBounds.delete(element);
			} else {
				observedBadgeBounds.set(element, count - 1);
			}
		}
		entry.observedBounds = undefined;
	}

	/** Use the painted media box — not a full-viewport <video> letterbox wrapper. */
	function layoutRectForEntry(entry) {
		const anchor = entry.anchor;
		if (!anchor?.isConnected) return null;
		if (anchor === document.documentElement) return {
			left: 0, top: 12, right: window.innerWidth - 12, bottom: window.innerHeight,
			width: window.innerWidth - 12, height: window.innerHeight - 12
		};
		const tag = anchor.tagName?.toLowerCase();
		if (isPlayerAnchor(anchor)) return visiblePlayerRect(anchor);
		if (gd?.isHost?.() && gd.isElementForeground(anchor) === true) {
			const box = anchor.getBoundingClientRect();
			const right = box.left - 5;
			const left = right - 110;
			if (left >= 0) return clipRectToViewport({
				left, right, top: box.top, bottom: Math.max(box.bottom, box.top + 28), width: 110, height: Math.max(box.height, 28)
			});
		}
		if (tag === 'a') {
			const card = findYoutubeFeedCard(anchor);
			if (card) {
				const layoutEl = findYoutubeLayoutElInCard(card) || anchor;
				return clipRectToViewport(layoutEl.getBoundingClientRect());
			}
			return clipRectToViewport(anchor.getBoundingClientRect());
		}
		return clipRectToViewport(entry.root?.getBoundingClientRect?.() ?? null);
	}

	function layoutBadge(el, rect, insidePlayer) {
		el.classList.toggle('badge--in-player', insidePlayer);
		const pad = 6;
		const { width: w, height: h } = el.getBoundingClientRect();
		if (insidePlayer) {
			if (w > rect.width || h > rect.height) {
				el.style.visibility = 'hidden';
				return;
			}
			el.style.top = `${rect.top + Math.min(pad, rect.height - h)}px`;
			el.style.left = `${rect.right - w - Math.min(pad, rect.width - w)}px`;
			el.style.visibility = 'visible';
			return;
		}
		let top = rect.top + pad;
		let left = rect.right - w - pad;
		top = Math.max(rect.top + 2, Math.min(top, rect.bottom - h - 2));
		left = Math.max(rect.left + 2, Math.min(left, rect.right - w - 2));
		top = Math.max(4, Math.min(top, window.innerHeight - h - 4));
		left = Math.max(4, Math.min(left, window.innerWidth - w - 4));
		el.style.visibility = 'visible';
		el.style.top = `${top}px`;
		el.style.left = `${left}px`;
		el.style.right = 'auto';
		el.style.bottom = 'auto';
	}

	function scheduleBadgeLayout() {
		if (badgeLayoutQueued || badges.size === 0 || !captureActive()) return;
		badgeLayoutQueued = true;
		requestAnimationFrame(() => {
			badgeLayoutQueued = false;
			if (!captureActive() || badges.size === 0) return;
			const overlay = findMediaOverlay();
			cullBackgroundBadges(overlay);

			// Read pass: resolve foreground state + target rect for every badge before touching the DOM.
			const plans = [];
			for (const [, entry] of badges) {
				if (!overlay && keepsYoutubeFeedBadge(entry) && entry.el.style.visibility === 'visible') continue;
				if (!entry.anchor?.isConnected) continue;
				const foreground = isElementForeground(entry.anchor, overlay);
				const rect = foreground ? layoutRectForEntry(entry) : null;
				plans.push({ el: entry.el, rect, insidePlayer: isPlayerAnchor(entry.anchor) });
			}

			// Write pass: apply all style mutations together.
			for (const { el, rect, insidePlayer } of plans) {
				if (!rect) {
					el.style.visibility = 'hidden';
					continue;
				}
				layoutBadge(el, rect, insidePlayer);
			}
		});
	}

	let hoveredYoutubeBadge;
	let youtubeHoverTimer;
	let youtubeLeaveTimer;
	function keepsYoutubeFeedBadge(entry) {
		return entry === hoveredYoutubeBadge && entry.youtubeFeed && entry.root.isConnected;
	}

	function targetYoutubeBadge(entry) {
		clearTimeout(youtubeLeaveTimer);
		if (entry === hoveredYoutubeBadge) return;
		hoveredYoutubeBadge?.el.classList.remove('badge--targeted');
		clearTimeout(youtubeHoverTimer);
		hoveredYoutubeBadge = entry;
		scheduleBadgeLayout();
		if (!entry) return;
		entry.el.classList.add('badge--targeted');
		youtubeHoverTimer = setTimeout(() => eagerPrefetch(entry.resolvedUrl), 200);
	}

	function leaveYoutubeBadge() {
		clearTimeout(youtubeLeaveTimer);
		if (hoveredYoutubeBadge) youtubeLeaveTimer = setTimeout(() => targetYoutubeBadge(undefined), 180);
	}

	const youtubePointerListeners = new AbortController();
	teardownFns.push(() => {
		youtubePointerListeners.abort();
		targetYoutubeBadge(undefined);
	});
	const youtubePointerOptions = { capture: true, passive: true, signal: youtubePointerListeners.signal };
	document.addEventListener('pointerover', (event) => {
		if (!yt?.isHost?.() || event.pointerType === 'touch') return;
		if (event.target === host) {
			clearTimeout(youtubeLeaveTimer);
			return;
		}
		const path = event.composedPath();
		const entry = [...badges.values()].find((badge) => badge.youtubeTarget &&
			(path.includes(badge.anchor) || (badge.root !== document.documentElement && path.includes(badge.root))));
		if (entry) targetYoutubeBadge(entry);
		else if (hoveredYoutubeBadge && keepsYoutubeFeedBadge(hoveredYoutubeBadge) &&
			path.some((node) => node.matches?.('ytd-video-preview, #preview, .video-preview'))) {
			const { left, right, top, bottom } = hoveredYoutubeBadge.root.getBoundingClientRect();
			if (event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom) {
				clearTimeout(youtubeLeaveTimer);
			} else leaveYoutubeBadge();
		} else leaveYoutubeBadge();
	}, youtubePointerOptions);
	document.addEventListener('pointerout', (event) => {
		if (event.pointerType !== 'touch' && !event.relatedTarget) leaveYoutubeBadge();
	}, youtubePointerOptions);

	window.addEventListener('scroll', () => {
		scheduleBadgeLayout();
		activeSite?.scheduleScrollScan?.();
	}, { passive: true });
	window.addEventListener('resize', scheduleBadgeLayout, { passive: true });
	document.addEventListener('scroll', (event) => {
		scheduleBadgeLayout();
		if (event.target !== document && activeSite?.id === 'tiktok') activeSite.scheduleScrollScan?.();
	}, { capture: true, passive: true });
	document.addEventListener('fullscreenchange', scheduleBadgeLayout);
	document.addEventListener('transitionend', scheduleBadgeLayout, true);
	document.addEventListener('animationend', scheduleBadgeLayout, true);
	document.addEventListener('load', (event) => {
		if (event.target?.tagName === 'IFRAME') {
			if (od?.isHost?.()) od.processFrame(event.target);
			if (gd?.isHost?.()) gd.handleMutationNodes([event.target]);
			if (capturesNetworkMedia()) processMediaElement(event.target);
			else if (directPlayerFormats(event.target)) watchElement(event.target);
		}
		scheduleBadgeLayout();
	}, true);

	function onMediaReady(event) {
		const media = event.target;
		if (!captureActive() || !media.matches?.('video, audio')) return;
		processMediaElement(media);
		scheduleBadgeLayout();
	}
	document.addEventListener('loadedmetadata', onMediaReady, true);
	document.addEventListener('playing', onMediaReady, true);
	document.addEventListener('encrypted', (event) => {
		const media = event.target;
		if (!media.matches?.('video, audio')) return;
		encryptedPlayers.add(media);
		media.removeAttribute(SCANNED_ATTR);
		for (const [key, badge] of badges) {
			if (badge.anchor === media) removeBadge(key);
		}
	}, true);

	function placeBadge(resolvedUrl, anchor, rawUrl, startPrefetch = false, activate) {
		const badgeKey = normalizeBadgeKey(resolvedUrl);
		if (isDismissedBadge(badgeKey)) return false;
		const root = findBadgeRoot(anchor);

		const existing = badges.get(badgeKey);
		if (existing) {
			if (shouldReanchorBadge(existing, anchor)) {
				releaseBadgeBounds(existing);
				existing.anchor = anchor;
				existing.root = root;
				if (existing.youtubeTarget && root !== document.documentElement && root.matches?.(':hover')) targetYoutubeBadge(existing);
				observeBadgeBounds(existing);
				scheduleBadgeLayout();
			}
			return true;
		}

		// Don't create badges for feed tiles that aren't the foreground media.
		if (!isElementForeground(anchor)) return false;

	const el = document.createElement('div');
	el.className = 'badge';
	el.style.visibility = 'hidden';
	const youtubeTarget = yt?.isHost?.() && !activate && (yt.isWatchPage() || yt.findFeedCard(anchor));
	if (youtubeTarget) {
		el.classList.add('badge--targeted-only');
		el.setAttribute('role', 'button');
		el.setAttribute('aria-label', 'Veloce download');
		el.tabIndex = 0;
		el.addEventListener('keydown', (event) => {
			if (event.target === el && (event.key === 'Enter' || event.key === ' ')) {
				event.preventDefault();
				el.click();
			}
		});
	}

	// Close button — removes this specific badge when clicked.
	const closeBtn = document.createElement('button');
	closeBtn.className = 'badge-close';
	closeBtn.textContent = '×';
	closeBtn.title = 'Dismiss this badge';
	closeBtn.addEventListener('click', (e) => {
		e.preventDefault();
		e.stopPropagation();
		dismissBadge(badgeKey, anchor);
	});
	el.appendChild(closeBtn);

	el.appendChild(iconSvg());
	const label = document.createElement('span');
	label.textContent = 'Veloce';
	el.appendChild(label);

		el.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (activate) { activate(); return; }
			const pageUrl = location.href.split('#')[0];
			interceptLog('step 0: badge click', { resolvedUrl, pageUrl, coordinatorOnline });
			try {
				const u = new URL(pageUrl);
				if (/youtube\.com/i.test(location.hostname) && u.pathname === '/playlist' && u.searchParams.get('list')) {
					openPlaylistOnlyMenu(pageUrl, el);
					return;
				}
			} catch { /* ignore */ }
			const currentAnchor = badges.get(badgeKey)?.anchor || anchor;
			openFormatMenu(resolvedUrl, currentAnchor, el, mf?.formatsForAnchor?.(currentAnchor) ||
				activeSite?.preloadedFormats?.(resolvedUrl, currentAnchor) || directPlayerFormats(currentAnchor, resolvedUrl) ||
				(currentAnchor.matches?.('a[href]') && (currentAnchor.hasAttribute('download') || FILE_EXT.test(currentAnchor.href))
					? formatsFromDownloadAnchor(currentAnchor) : null));
		});
		el.addEventListener('mouseenter', () => {
			const directAnchor = anchor.matches?.('a[href]') && (anchor.hasAttribute('download') || FILE_EXT.test(anchor.href));
			if (youtubeTarget) targetYoutubeBadge(badges.get(badgeKey));
			else if (!activate && !directAnchor && !directPlayerFormats(anchor, resolvedUrl) &&
				shouldStartPrefetch(resolvedUrl, anchor)) eagerPrefetch(resolvedUrl);
		}, { passive: true });

		shadow.appendChild(el);
		badgeKeys.add(badgeKey);
		const entry = {
			el, anchor, root, rawUrl, resolvedUrl, labelEl: label, youtubeTarget,
			youtubeFeed: youtubeTarget && Boolean(findYoutubeFeedCard(anchor))
		};
		badges.set(badgeKey, entry);
		if (youtubeTarget && root !== document.documentElement && root.matches?.(':hover')) targetYoutubeBadge(entry);
		observeBadgeBounds(entry);

		if (localFormatCache.has(badgeKey)) {
			markBadgeReady(badgeKey);
		} else if (startPrefetch) {
			el.classList.add('badge-loading');
			prefetchPageUrls([{ url: resolvedUrl }]);
		}

		scheduleBadgeLayout();

		return true;
	}

	function positionMenu(menu) {
		menu.style.top = '50%';
		menu.style.left = '50%';
		menu.style.transform = 'translate(-50%, -50%)';
		menu.setAttribute('role', 'dialog');
		menu.setAttribute('aria-label', menu.querySelector('.menu-title')?.textContent || 'Download');
		menu.setAttribute('aria-modal', 'true');
	}

	function openBatchDialog(heading, back) {
		closeMenu();
		const menu = document.createElement('div');
		menu.className = 'menu batch-review';
		const title = document.createElement('div');
		title.className = 'menu-title';
		title.textContent = heading;
		const cancel = document.createElement('button');
		cancel.type = 'button';
		cancel.className = 'menu-close';
		cancel.textContent = 'Cancel';
		cancel.addEventListener('click', closeMenu);
		const footer = document.createElement('div');
		footer.className = 'batch-review-footer';
		if (back) {
			const previous = document.createElement('button');
			previous.className = 'menu-close';
			previous.type = 'button';
			previous.textContent = 'Back';
			previous.addEventListener('click', back);
			footer.appendChild(previous);
		}
		footer.appendChild(cancel);
		menu.append(title, footer);
		shadow.appendChild(menu);
		openMenu = menu;
		positionMenu(menu);
		cancel.focus({ preventScroll: true });
		return { menu, footer, isOpen: () => openMenu === menu, close: closeMenu };
	}

	function showLoadingStatus(menu, closeBtn) {
		const status = document.createElement('div');
		status.className = 'menu-status menu-loading';

		const spinner = document.createElement('div');
		spinner.className = 'menu-spinner';
		status.appendChild(spinner);

		const text = document.createElement('span');
		text.textContent = 'Loading formats…';
		status.appendChild(text);

		menu.insertBefore(status, closeBtn);

		return {
			stop() {
				status.remove();
			},
			setInstant() {
				text.textContent = 'Ready';
			}
		};
	}

	function showVeloceToast(message, isError) {
		interceptLog(isError ? 'ERROR toast' : 'OK toast', message);
		const t = document.createElement('div');
		t.textContent = message;
		t.style.cssText = [
			'position:fixed', 'bottom:24px', 'left:50%', 'transform:translateX(-50%)',
			'z-index:2147483647', 'padding:12px 20px', 'border-radius:12px',
			'font:600 14px system-ui,sans-serif', 'color:#fff', 'max-width:90vw',
			isError ? 'background:#c0392b' : 'background:#0d6b4d',
			'box-shadow:0 8px 32px rgba(0,0,0,.45)', 'pointer-events:none'
		].join(';');
		document.body.appendChild(t);
		setTimeout(() => t.remove(), isError ? 6000 : 3500);
	}

	function appendPlaylistDownloadOption(menu, closeBtn, pageUrl) {
		yt?.appendPlaylistDownloadOption?.(menu, closeBtn, pageUrl);
	}

	function isManifestFormat(fmt) {
		const u = fmt.url || '';
		let googlevideoManifest = false;
		try {
			const host = new URL(u).hostname.toLowerCase();
			googlevideoManifest =
				host === 'manifest.googlevideo.com' || host.endsWith('.manifest.googlevideo.com');
		} catch { /* ignore */ }
		return fmt.kind === 'manifest' ||
			fmt.kind === 'adaptive' ||
			googlevideoManifest ||
			/\/manifest\//i.test(u) ||
			/\.m3u8(\?|$)/i.test(u) ||
			/\.mpd(\?|$)/i.test(u);
	}

	/** Build a save name from a format row — never use the "Direct" prefix as the stem. */
	function fileNameFromFormat(fmt) {
		if (fmt.fileName && String(fmt.fileName).trim()) {
			return String(fmt.fileName).trim().replace(/[\\/:*?"<>|]/g, '_');
		}
		const label = String(fmt.label || '').trim();
		const parts = label.split(/\s+[—–-]\s+/); // em dash / en dash / hyphen
		const looksLikeFile = (s) => /\.[a-z0-9]{2,5}$/i.test(s || '');
		let raw = '';
		if (parts.length >= 2 && looksLikeFile(parts[1])) {
			raw = parts[1];
		} else if (parts.length >= 2 && /^direct$/i.test(parts[0]) && parts[1]) {
			// "Direct — Let%2CS+Fight.mp4" or "Direct — name (size)"
			raw = parts[1].replace(/\s+\([\d.]+\s*[KMG]?B\)\s*$/i, '').trim();
		} else if (looksLikeFile(parts[0])) {
			raw = parts[0];
		} else if (parts[0] && !/^direct$/i.test(parts[0])) {
			raw = parts[0];
		} else {
			raw = 'download';
		}
		try {
			raw = decodeURIComponent(raw.replace(/\+/g, '%20'));
		} catch {
			raw = raw.replace(/\+/g, ' ');
		}
		const qualifier =
			parts[1] &&
			(parts[1].includes('video only') || parts[1].includes('audio only'))
				? ` [${parts[1].replace(/mp4|webm|m4a|mp3/g, '').trim()}]`
				: '';
		let name = `${raw}${qualifier}`;
		const ext = fmt.ext || '';
		if (ext && !new RegExp(`${ext.replace('.', '\\.')}$`, 'i').test(name)) {
			name += ext;
		}
		return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || 'download';
	}

	function formatDownloadSize(bytes) {
		if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown';
		const power = bytes ? Math.max(0, Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))) : 0;
		return `${(bytes / 1024 ** power).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][power]}`;
	}

	function readDownloadName(headers) {
		const value = headers.get('content-disposition') || '';
		const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)?.[1];
		if (encoded) {
			try { return decodeURIComponent(encoded.trim()); } catch { /* Use the plain name when supplied. */ }
		}
		const name = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(value);
		return (name?.[1] ?? name?.[2] ?? '').trim();
	}

	function reviewDownload(menu, closeBtn, fmt, url, anchor, immediate = false) {
		menu.dataset.review = 'true';
		menu.querySelectorAll('.menu-item, .menu-status').forEach((element) => element.remove());
		const title = menu.querySelector('.menu-title');
		title.textContent = 'Review download';
		menu.setAttribute('aria-label', title.textContent);

		let fileName = fileNameFromFormat(fmt);
		let size = Number.isFinite(fmt.filesize) && fmt.filesize > 0 ? fmt.filesize : NaN;
		const pageUrl = location.href.split('#')[0];
		const sourceUrl = url && url !== fmt.url ? url : pageUrl;
		const manifest = isManifestFormat(fmt);
		if (!nativeDownloadChoices.has(menu) && !fmt.browserDownload && !manifest &&
			fmt.url && isHttpUrl(fmt.url) && fmt.kind === 'direct') {
			nativeDownloadChoices.set(menu, { href: fmt.url, download: fileName });
			closeBtn.textContent = 'No, use browser';
		}
		const nameInfo = document.createElement('strong');
		const details = document.createElement('div');
		const destination = document.createElement('div');
		const overview = document.createElement('div');
		overview.className = 'menu-status';
		overview.append(nameInfo, details, destination);
		menu.insertBefore(overview, closeBtn);
		const draw = () => {
			nameInfo.textContent = fileName;
			const ext = /\.([a-z0-9]{1,12})$/i.exec(fileName)?.[1] || fmt.ext?.replace(/^\./, '');
			details.textContent = `${ext ? ext.toUpperCase() + ' · ' : ''}${fmt.sizeLabel || formatDownloadSize(size)}`;
		};
		draw();
		if (fmt.browserDownload) {
			destination.textContent = fmt.coordinatorLink ?
				'Veloce uses its Rust engine. Use your browser if the site requires a signed-in session.' :
				'Uses your signed-in browser session.';
			if (gd?.isHost?.() && !fmt.sizeLabel && !Number.isFinite(size)) {
				safeSendMessage({ type: 'VELOCE_GOOGLE_DRIVE_FILE_SIZE' }, (response) => {
					if (menu !== openMenu || !Number.isSafeInteger(response?.bytes) || response.bytes <= 0) return;
					size = response.bytes;
					draw();
				});
			}
		} else {
			safeSendMessage({ type: 'VELOCE_SAVE_DIRECTORY' }, (response) => {
				if (response?.path && menu === openMenu) destination.textContent = `Save to ${response.path}`;
			});
		}

		const proceed = document.createElement('button');
		proceed.type = 'button';
		proceed.className = fmt.coordinatorLink ? 'menu-item' : 'menu-item menu-item-recommended';
		proceed.textContent = fmt.browserDownload ? 'Continue in browser' : 'Continue download';
		menu.insertBefore(proceed, closeBtn);
		const fileUrl = isHttpUrl(fmt.url) ? new URL(fmt.url) : null;
		let signed = false;
		fileUrl?.searchParams.forEach((_value, name) => {
			if (/^(?:sig(?:nature|n)?|token|auth|expires?|key|uuid|at|confirm|x-amz-|x-goog-)/i.test(name)) signed = true;
		});
		if (!immediate && fmt.kind === 'direct' && !fmt.browserDownload && fmt.source !== 'mediafire' && !manifest &&
			fileUrl?.origin === location.origin && !signed) {
			menu.tabIndex = -1;
			menu.focus({ preventScroll: true });
			proceed.disabled = true;
			details.textContent = 'Checking file details…';
			void fetch(fmt.url, { method: 'HEAD', signal: AbortSignal.timeout(2500) })
				.then((response) => {
					if (!response.ok || menu !== openMenu) return;
					const remoteName = readDownloadName(response.headers);
					const mime = response.headers.get('content-type') || '';
					if (!remoteName && mime.startsWith('text/html') && !/\.html?$/i.test(fileName)) return;
					if (remoteName) fileName = fileNameFromFormat({ fileName: remoteName.split(/[\\/]/).at(-1) });
					const length = response.headers.get('content-length');
					if (length !== null && /^\d+$/.test(length)) size = Number(length);
				})
				.catch(() => {})
				.finally(() => {
					if (menu !== openMenu) return;
					draw();
					proceed.disabled = false;
					if (shadow.activeElement === menu) proceed.focus({ preventScroll: true });
				});
		} else {
			proceed.focus({ preventScroll: true });
		}
		const startWithVeloce = async (button) => {
			if (anchor?.mediaKeys || encryptedPlayers.has(anchor)) {
				closeMenu();
				return;
			}
			if (!extensionAlive()) {
				showVeloceToast('Veloce was updated. Refresh this page and try again.', true);
				return;
			}
			button.disabled = true;
			destination.setAttribute('role', 'status');
			destination.textContent = 'Waiting for the coordinator to accept this download…';
			const youtubeUrl = yt?.canonicalUrl(sourceUrl);
			if (youtubeUrl && !yt.downloadTitle(youtubeUrl, anchor, [fmt])) {
				destination.textContent = 'Finding the video title…';
				const resolvedTitle = await yt.lookupDownloadTitle(youtubeUrl);
				if (menu !== openMenu) return;
				const id = new URL(youtubeUrl).searchParams.get('v') || urlLeaf(youtubeUrl);
				fileName = sanitizeName(resolvedTitle || id).slice(0, 180) + (fmt.ext || '.mp4');
				draw();
				destination.textContent = 'Waiting for the coordinator to accept this download…';
			}
			if (fmt.coordinatorLink) proceed.disabled = true;
			const reviewId = driveFileId(fmt.coordinatorLink?.directUrl) ? crypto.randomUUID() : undefined;
			if (reviewId) {
				destination.setAttribute('role', 'status');
				destination.textContent = 'Checking the Drive link with the Rust engine…';
				activeDriveReview = {
					id: reviewId,
					finish(error) {
						if (menu !== openMenu) return;
						activeDriveReview = null;
						if (error) {
							destination.textContent = error;
							button.disabled = false;
							proceed.disabled = false;
						} else {
							closeMenu();
						}
					}
				};
			}
			const browserFormat = fmt.source === 'mediafire' && mf?.formatsForAnchor?.(anchor)?.[0];
			const youtube = fmt.source === 'youtube' && yt?.canonicalUrl(sourceUrl);
			const youtubeSelection = youtube && fmt.kind === 'adaptive' && fmt.url?.startsWith(youtube + '#veloce-height=')
				? fmt.url : undefined;
			const payload = {
				url: youtubeSelection || normalizeFormatUrl(fmt.coordinatorLink?.sourceUrl || fmt.streamUrl ||
					(fmt.kind === 'manifest' && fmt.url === url ? fmt.url : sourceUrl)),
				directUrl: manifest ? undefined : fmt.coordinatorLink?.directUrl || browserFormat?.url || fmt.url || undefined,
				source: fmt.source || (activeSite?.id === 'catchall' ? 'generic' : activeSite?.id),
				formatKind: manifest ? 'manifest' : fmt.kind,
				mediafireBrowserLink: !!browserFormat,
				pageUrl,
				referer: fmt.referer || youtube || pageUrl,
				fileName,
				reviewId,
				ext: fmt.kind === 'direct' ? /\.[a-z0-9]{1,12}$/i.exec(fileName)?.[0] : fmt.ext,
				queuedAt: Date.now()
			};
			safeSendMessage({ type: 'VELOCE_NEW_DOWNLOAD', payload }, (response) => {
				if (response?.ok) {
					if (!reviewId && openMenu === menu) closeMenu();
				} else {
					const message = response?.error || 'Could not reach Veloce. Reconnect the coordinator and try again.';
					destination.textContent = message;
					if (reviewId && activeDriveReview?.id === reviewId) activeDriveReview.finish(message);
					else {
						button.disabled = false;
						if (fmt.coordinatorLink) proceed.disabled = false;
						showVeloceToast(message, true);
					}
				}
			});
		};

		if (immediate) startWithVeloce(proceed);
		proceed.addEventListener('click', (event) => {
			event.stopPropagation();
			if (!fmt.browserDownload) {
				startWithVeloce(proceed);
				return;
			}
			closeMenu();
			try {
				if (fmt.continueInBrowser) fmt.continueInBrowser();
				else location.assign(fmt.url);
			} catch (error) {
				showVeloceToast(error?.message || 'Could not start this browser download.', true);
			}
		});
		if (fmt.coordinatorLink) {
			closeBtn.textContent = 'Close';
			const rust = document.createElement('button');
			rust.type = 'button';
			rust.className = 'menu-item menu-item-recommended';
			rust.textContent = 'Download with Veloce';
			rust.addEventListener('click', (event) => {
				event.stopPropagation();
				startWithVeloce(rust);
			});
			menu.insertBefore(rust, proceed);
			rust.focus({ preventScroll: true });
		} else if (nativeDownloadChoices.has(menu)) {
			const dismiss = document.createElement('button');
			dismiss.type = 'button';
			dismiss.className = 'menu-item';
			dismiss.textContent = 'Close';
			dismiss.addEventListener('click', (event) => {
				event.stopPropagation();
				closeMenu();
			});
			menu.appendChild(dismiss);
		}
	}

	function displayName(url, anchor, rows) {
		const youtubeTitle = yt?.downloadTitle?.(url, anchor, rows);
		if (youtubeTitle) return sanitizeName(youtubeTitle).slice(0, 180);
		const explicit = rows?.length === 1 ? rows[0].fileName : null;
		const card = findBadgeRoot(anchor);
		const cardTitle = card && globalThis.__veloceMedia.queryOpenRoots(card, '#video-title, h1, h2, h3, [data-testid="tweetText"]').next().value;
		const pageTitle = url && normalizeBadgeKey(url) === normalizeBadgeKey(location.href);
		const pageOwnsMedia = anchor?.matches?.('video, audio, iframe') || pageTitle;
		const values = [explicit, anchor?.getAttribute?.('download'), cardTitle?.textContent,
			activeSite?.extractMediaName?.(url, anchor), anchor?.getAttribute?.('title'),
			anchor?.getAttribute?.('aria-label'),
			pageOwnsMedia && document.querySelector('meta[property="og:title"]')?.content,
			pageOwnsMedia && document.title, urlLeaf(url)];
		return values.filter(Boolean).map(sanitizeName).find((name) =>
			name && !/^(?:download|videoplayback|watch|view|[a-f0-9-]{32,})(?:\.[\w]+)?$/i.test(name))?.slice(0, 180) || 'Media download';
	}

	function showFormatsInMenu(menu, closeBtn, formats, url, loading, anchor) {
		loading?.stop();
		const youtube = Boolean(yt?.canonicalUrl(url));
		const stem = youtube ? menu.dataset.fileStem || displayName(url, anchor, formats)
			: (menu.dataset.fileStem || displayName(url, anchor, formats)).replace(fileExtension, '');
		const named = formats.map((format) => {
			if (ig?.canonicalPostUrl?.(url) && format.kind !== 'adaptive' &&
				format.av !== 'audio' && !/\baudio only\b/i.test(format.label || '')) {
				// An Instagram preview URL does not establish that the file has audio.
				format = { ...format, id: 'best', label: 'Video with sound', url: '', ext: '.mp4', source: 'instagram', kind: 'adaptive' };
			}
			if (format.fileName && (format.browserDownload || format.kind === 'direct' || !menu.dataset.fileStem)) return format;
			const quality = /\b(?:\d{3,4}p|\d{2,3}kbps|best|audio|stream)\b/i.exec(format.label || '')?.[0];
			const suffix = format.ext ? '.' + format.ext.replace(/^\./, '') : '';
			return { ...format, title: youtube ? yt.downloadTitle(url, anchor, formats) || undefined : format.title,
				fileName: stem + (!youtube && quality ? '_' + quality : '') + suffix };
		});
		if (named.length === 1 && named[0].kind === 'direct' &&
			(named[0].browserDownload || nativeDownloadChoices.has(menu) || named[0].source === 'mediafire')) {
			reviewDownload(menu, closeBtn, named[0], url, anchor);
			return;
		}
		appendPlaylistDownloadOption(menu, closeBtn, location.href.split('#')[0]);
		for (const fmt of named) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'menu-item';
			if (fmt.id === 'best') button.classList.add('menu-item-recommended');
			button.textContent = fmt.label;
			if (youtube && !/·\s*[\d.]+\s*(?:[KMGT]i?B|B)\s*$/i.test(fmt.label)) {
				const size = fmt.filesize > 0
					? (fmt.kind === 'adaptive' ? '~' : '') + formatDownloadSize(fmt.filesize)
					: 'Size unknown';
				button.setAttribute('aria-label', fmt.label);
				button.setAttribute('aria-description', size);
				button.append(' · ' + size);
			}
			button.addEventListener('click', (event) => {
				event.stopPropagation();
				if (fmt.action) {
					closeMenu();
					fmt.action();
					return;
				}
				reviewDownload(menu, closeBtn, fmt, url, anchor, !fmt.browserDownload);
			});
			menu.insertBefore(button, closeBtn);
		}
	}


	function openPlaylistOnlyMenu(pageUrl, badgeEl) {
		closeMenu();
		keepMenuBadgeVisible(badgeEl);
		const menu = document.createElement('div');
		menu.className = 'menu';
		const title = document.createElement('div');
		title.className = 'menu-title';
		title.textContent = 'Playlist';
		menu.appendChild(title);
		const closeBtn = document.createElement('button');
		closeBtn.className = 'menu-close';
		closeBtn.textContent = 'Cancel';
		closeBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			closeMenu();
		});
		menu.appendChild(closeBtn);
		shadow.appendChild(menu);
		openMenu = menu;
		positionMenu(menu);
		const hint = document.createElement('div');
		hint.className = 'menu-status';
		hint.textContent = 'Format rules come from Veloce Settings → Playlist downloads (audio / 720p / etc.).';
		menu.insertBefore(hint, closeBtn);
		appendPlaylistDownloadOption(menu, closeBtn, pageUrl);
	}

	function loadYoutubeFormats(menu, closeBtn, title, url, anchor, cached) {
		let player = [];
		let coordinator = cached || [];
		let coordinatorPending = !coordinator.length;
		let playerPending = true;
		let failure;
		let titleLookupStarted = false;
		let fallbackTitle;
		const loading = coordinator.length ? null : showLoadingStatus(menu, closeBtn);
		const height = (row) => row.height || Number(/\b\d{2,4}x(\d{2,4})\b|\b(\d{2,4})p\b/i
			.exec(row.label.split(' — ').at(-1))?.slice(1).find(Boolean) || 0);

		function render() {
			if (openMenu !== menu || menu.dataset.review) return;
			const formats = new Map();
			for (const row of [...coordinator, ...player]) {
				const size = height(row);
				const key = row.id === 'best' ? 'best'
					: size ? `${size}:${row.ext}:${row.kind || 'progressive'}` : row.id;
				const previous = formats.get(key);
				formats.set(key, previous?.filesize && !row.filesize ? { ...row, filesize: previous.filesize } : row);
			}
			const rows = [...formats.values()].sort((a, b) => a.id === 'best' ? -1 : b.id === 'best' ? 1 : height(b) - height(a));
			if (!rows.length && (coordinatorPending || playerPending)) return;
			loading?.stop();
			menu.querySelectorAll('.menu-item, .menu-status').forEach((element) => element.remove());
			const videoTitle = yt.downloadTitle(url, anchor, rows) || fallbackTitle;
			if (!videoTitle && !titleLookupStarted) {
				titleLookupStarted = true;
				void yt.lookupDownloadTitle(url).then((value) => {
					fallbackTitle = value;
					render();
				});
			}
			if (videoTitle) {
				title.textContent = sanitizeName(videoTitle).slice(0, 180);
				menu.dataset.fileStem = title.textContent;
			}
			if (rows.length) showFormatsInMenu(menu, closeBtn,
				videoTitle ? rows.map((row) => ({ ...row, title: row.title || videoTitle })) : rows,
				url, null, anchor);
			const statusText = coordinatorPending ? 'Checking more qualities…' :
				failure ? (rows.length ? 'More qualities could not be loaded.' : failure) : '';
			if (statusText) {
				const status = document.createElement('div');
				status.className = 'menu-status';
				status.setAttribute('role', 'status');
				status.textContent = statusText;
				menu.insertBefore(status, closeBtn);
			}
		}

		if (coordinatorPending) {
			const port = extensionAlive() ? safeConnect('veloce-busy') : null;
			safeSendMessage({ type: 'VELOCE_LIST_FORMATS', url: normalizeBadgeKey(url), force: true }, (response) => {
				try { port?.disconnect(); } catch { /* ignore */ }
				coordinatorPending = false;
				coordinator = response?.formats || [];
				if (coordinator.length) storeFormats(url, coordinator);
				else failure = response?.error || 'No YouTube formats found. Try opening the video.';
				render();
			});
		}
		void yt.readPlayerFormats(normalizeBadgeKey(url)).then((rows) => {
			playerPending = false;
			player = rows;
			render();
		});
		render();
	}

	async function openFormatMenu(resolvedUrl, anchor, badgeEl, preloadedFormats, nativeLink, mediaTitle) {
		const pageUrl = location.href.split('#')[0];
		const url = resolvedUrl || resolveDownloadUrl(anchor?.currentSrc || anchor?.src || anchor?.href, anchor);
		closeMenu();
		keepMenuBadgeVisible(badgeEl);
		const epoch = menuEpoch;
		interceptLog('step E: openFormatMenu', {
			resolvedUrl,
			url,
			pageUrl,
			preloaded: preloadedFormats?.length ?? 0,
			coordinatorOnline
		});
		const menu = document.createElement('div');
		menu.className = 'menu';

		const title = document.createElement('div');
		title.className = 'menu-title';
		title.textContent = mediaTitle || displayName(url, anchor, preloadedFormats);
		menu.dataset.fileStem = title.textContent;
		menu.appendChild(title);

		const closeBtn = document.createElement('button');
		closeBtn.className = 'menu-close';
		if (nativeLink) nativeDownloadChoices.set(menu, nativeLink);
		closeBtn.textContent = nativeLink ? 'No, use browser' : 'Cancel';
		closeBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			closeMenu();
			const browserLink = nativeDownloadChoices.get(menu);
			if (browserLink) useNativeDownload(browserLink);
		});
		menu.appendChild(closeBtn);

		shadow.appendChild(menu);
		openMenu = menu;
		positionMenu(menu);

		if (!url && !preloadedFormats?.length) {
			interceptLog('step E1: ABORT — no URL', { pageUrl });
			const err = document.createElement('div');
			err.className = 'menu-status';
			err.textContent = 'No downloadable URL found for this item.';
			menu.insertBefore(err, closeBtn);
			return;
		}

		if (preloadedFormats?.length) {
			interceptLog('step E2: preloaded formats (no yt-dlp)', { count: preloadedFormats.length, labels: preloadedFormats.map((f) => f.label) });
			showFormatsInMenu(menu, closeBtn, preloadedFormats, url || pageUrl, null, anchor);
			return;
		}

		const githubFormats = formatsForGithubUrl(url);
		if (githubFormats?.length) {
			interceptLog('step E2: github direct formats', { url: githubFormats[0].url });
			showFormatsInMenu(menu, closeBtn, githubFormats, githubFormats[0].url);
			return;
		}

		if (isGithubRepoBrowseUrl(url)) {
			interceptLog('step E1: ABORT — github repo browse (not a file)', { url });
			const err = document.createElement('div');
			err.className = 'menu-status';
			err.textContent = 'Not a direct file — close to follow the link, or open a file page first.';
			menu.insertBefore(err, closeBtn);
			return;
		}

		const badgeKey = normalizeBadgeKey(url);
		const cached = localFormatCache.get(badgeKey);
		if (yt?.isHost?.() && yt.canonicalUrl(url)) {
			loadYoutubeFormats(menu, closeBtn, title, url, anchor, cached);
			return;
		}
		if (cached?.length) {
			interceptLog('step E2: local cache HIT', { badgeKey, count: cached.length });
			showFormatsInMenu(menu, closeBtn, cached, url, null);
			return;
		}

		interceptLog('step F: loading formats', { badgeKey, url });
		const loading = showLoadingStatus(menu, closeBtn);
		pendingMenuUrl = badgeKey;
		pendingMenuEpoch = epoch;

		const finishWithFormats = (formats, fromCache = false) => {
			if (epoch !== menuEpoch || !openMenu || pendingMenuUrl !== badgeKey) return;
			if (title.textContent === 'Media download') {
				title.textContent = displayName(url, anchor, formats);
				menu.dataset.fileStem = title.textContent;
				menu.setAttribute('aria-label', title.textContent);
			}
			interceptLog('step H: formats ready', { badgeKey, count: formats?.length ?? 0, fromCache });
			if (formats?.length) storeFormats(url, formats);
			if (fromCache) loading.setInstant();
			loading.stop();
			if (!formats?.length) {
				interceptLog('step H1: ERROR — empty formats', { badgeKey });
				const err = document.createElement('div');
				err.className = 'menu-status';
				err.textContent = 'No formats found. Is the backend running?';
				menu.insertBefore(err, closeBtn);
				pendingMenuUrl = null;
				return;
			}
			showFormatsInMenu(menu, closeBtn, formats, url, null, anchor);
			pendingMenuUrl = null;
		};

		const finishWithError = (error) => {
			if (epoch !== menuEpoch || !openMenu || pendingMenuUrl !== badgeKey) return;
			interceptLog('step H1: ERROR', { badgeKey, error: error || 'unknown' });
			loading.stop();
			const err = document.createElement('div');
			err.className = 'menu-status';
			err.textContent = error || 'No formats found. Is the backend running?';
			menu.insertBefore(err, closeBtn);
			pendingMenuUrl = null;
		};

		let busyPort = null;
		if (extensionAlive()) {
			busyPort = safeConnect('veloce-busy');
		}

		// The background already checks its prefetch cache before making this request.
		safeSendMessage({ type: 'VELOCE_LIST_FORMATS', url: badgeKey, force: true }, (resp) => {
			if (busyPort) {
				try { busyPort.disconnect(); } catch { /* ignore */ }
			}
			if (resp?.formats?.length) {
				finishWithFormats(resp.formats, !!resp.cached);
			} else {
				finishWithError(resp?.error || (extensionDead ? 'Veloce was updated — refresh this page (F5).' : undefined));
			}
		});
	}


	function shouldWatchLink(a) {
		try {
			const href = a.href;
			if (!href || href.startsWith('javascript:') || !isHttpUrl(href) || browserOwnsDownload(href)) return false;
			if (CDN_IMAGE.test(href) && /\.(jpe?g|webp|png|gif)(\?|#|$)/i.test(href)) return false;
			if (yt?.shouldWatchLink) {
				const ytWatch = yt.shouldWatchLink(a);
				if (ytWatch !== null && ytWatch !== undefined) return ytWatch;
			}
			// Feed pages: video nodes resolve the same post URL — skip link observers.
			if (isVideoHost(location.hostname) && /\/(p|reel|tv)\//.test(href)) {
				return !isSocialFeedPage();
			}
			return a.hasAttribute('download') || FILE_EXT.test(href);
		} catch {
			return false;
		}
	}

	function resetScanStateDeep(root) {
		function walk(node) {
			if (!node || node.nodeType !== 1) return;
			if (node.hasAttribute?.(WATCH_ATTR) || node.hasAttribute?.(SCANNED_ATTR) || node.hasAttribute?.(CARD_WATCH_ATTR)) {
				try { mediaIo.unobserve(node); } catch { /* ignore */ }
				watchedElements.delete(node);
				try { cardIo.unobserve(node); } catch { /* ignore */ }
				try { igCardIo.unobserve(node); } catch { /* ignore */ }
				node.removeAttribute(WATCH_ATTR);
				node.removeAttribute(SCANNED_ATTR);
				node.removeAttribute(CARD_WATCH_ATTR);
			}
			for (const child of node.children || []) walk(child);
			if (node.shadowRoot) walk(node.shadowRoot);
		}
		if (root?.nodeType === 1) walk(root);
	}

	const cardIo = new IntersectionObserver(
		(entries) => {
			if (!captureActive()) return;
			for (const entry of entries) {
				if (!entry.isIntersecting) continue;
				activeSite?.processFeedCard?.(entry.target);
			}
		},
		{ rootMargin: `${BADGE_MARGIN_PX}px`, threshold: 0.01 }
	);

	const igCardIo = new IntersectionObserver(
		(entries) => {
			if (!captureActive()) return;
			for (const entry of entries) {
				if (!entry.isIntersecting) continue;
				if (entry.target.tagName === 'ARTICLE') {
					ig?.processFeedArticle?.(entry.target);
				}
			}
		},
		{ rootMargin: `${BADGE_MARGIN_PX}px`, threshold: 0.01 }
	);

	function processMediaElement(el) {
		if (!captureActive() || !el) return null;
		if (!shouldBadgeMediaElement(el)) return null;
		if (el.mediaKeys || encryptedPlayers.has(el)) return null;

		const siteResult = activeSite?.processMediaElement?.(el);
		if (siteResult || capturesNetworkMedia()) return siteResult;
		return processDirectLink(el);
	}

	function processDirectLink(el) {

		const tag = el.tagName;
		let anchor = el;
		const player = tag === 'A' ? null : playerSource(el);
		let rawUrl = tag === 'A' ? el.href : (player.url || '');
		let url = rawUrl ? resolveDownloadUrl(rawUrl, anchor) : null;
		if (player && (mediaFormat(player.url, player.mime)?.kind === 'manifest' || isManifestFormat({ url: player.url }))) {
			url = location.href.split('#')[0];
		}

		if (!url && tag === 'A' && isYoutubeHost()) {
			url = canonicalYoutubeUrl(el.href);
		}

		if (!url && (tag === 'VIDEO' || tag === 'AUDIO')) {
			if (isYoutubeHost()) {
				url = findYoutubeWatchUrl(anchor);
			} else if (isInstagramHost()) {
				url = ig?.resolveVideoPageUrl?.(anchor);
			} else {
				url = canonicalYoutubeUrl() || (isDedicatedMediaPage() ? location.href.split('#')[0] : null);
			}
			rawUrl = rawUrl || url || '';
		}
		const urlKey = url ? normalizeBadgeKey(url) : null;
		if (tag === 'VIDEO' || tag === 'AUDIO') {
			for (const [key, badge] of badges) {
				if (key !== urlKey && badge.anchor === el) removeBadge(key);
			}
		}
		if (!url || siteContext.isTrapUrl(url)) return null;
		if (!shouldAttemptBadge(urlKey, anchor)) return null;
		if (el !== anchor && !shouldAttemptBadge(urlKey, el)) return null;
		if (anchor.getAttribute(SCANNED_ATTR) && badges.has(urlKey)) return url;

		const overlay = findMediaOverlay();
		if (overlay && !overlay.contains(el) && !overlay.contains(anchor)) return null;

		const directLink = tag === 'A' && (el.hasAttribute('download') || FILE_EXT.test(el.href));
		const startPrefetch = !directLink && !directPlayerFormats(anchor, url) && shouldStartPrefetch(url, anchor);
		const placed = placeBadge(url, anchor, rawUrl || url, startPrefetch);
		if (!placed) return null;

		anchor.setAttribute(SCANNED_ATTR, '1');
		if (el !== anchor) el.setAttribute(SCANNED_ATTR, '1');
		try { mediaIo.unobserve(el); } catch { /* ignore */ }
		return url;
	}

	let watchBudget = 80;
	const watchedElements = new Set();

	function watchElement(el) {
		if (!captureActive() || watchBudget <= 0) return false;
		if (!el || el.getAttribute(WATCH_ATTR)) return true;
		const tag = el.tagName;
		if (tag === 'A') {
			if (!shouldWatchLink(el)) return true;
		} else if (tag === 'IFRAME') {
			if (!directPlayerFormats(el) && !capturesNetworkMedia()) return true;
		} else if (tag !== 'VIDEO' && tag !== 'AUDIO') {
			return true;
		}
		watchBudget--;
		el.setAttribute(WATCH_ATTR, '1');
		watchedElements.add(el);
		mediaIo.observe(el);
		if (isNearViewport(el, BADGE_MARGIN_PX)) processMediaElement(el);
		return true;
	}

	function scanSubtree(root) {
		if (!captureActive() || !root) return;
		if (activeSite?.scanSubtree?.(root)) return;

		if (root.nodeType === 1) watchElement(root);
		if (watchBudget <= 0) return;
		const candidates = root.querySelectorAll?.(
			'a[href]:not([data-veloce-watch]), video:not([data-veloce-watch]), audio:not([data-veloce-watch]), iframe[src]:not([data-veloce-watch])'
		) ?? [];
		for (const candidate of candidates) {
			watchElement(candidate);
			if (watchBudget <= 0) break;
		}
	}

	const mediaIo = new IntersectionObserver(
		(entries) => {
			if (!captureActive()) return;
			for (const entry of entries) {
				if (!entry.isIntersecting) continue;
				processMediaElement(entry.target);
			}
		},
		{ rootMargin: `${BADGE_MARGIN_PX}px`, threshold: 0.01 }
	);

	function scan() {
		if (!captureActive()) return;
		pruneBadges();
		watchBudget = activeSite?.getWatchBudget?.() ?? 80;
		if (activeSite?.scan?.({ value: watchBudget })) return;
		scanSubtree(document.documentElement);
	}

	document.addEventListener('click', (e) => {
		if (passingToBrowser || !interceptEnabled || !extensionAlive()) return;

		try {
			document.documentElement.setAttribute('data-veloce-coordinator', coordinatorOnline ? '1' : '0');
			window.postMessage({
				source: 'veloce-extension',
				type: 'VELOCE_COORDINATOR',
				online: coordinatorOnline
			}, '*');
		} catch { /* ignore */ }

		if ((anikoto?.isHost() && anikoto.handleDocumentClick(e)) || gd?.handleDocumentClick?.(e) || omni?.handleDocumentClick?.(e)) return;

		const a = e.target.closest?.('a[href]');
		if (!a) return;
		const href = a.href;
		if (!href || !isHttpUrl(href) || browserOwnsDownload(href) || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
		if (!a.hasAttribute('download') && !FILE_EXT.test(href)) return;

		if (!captureActive() || !coordinatorOnline || siteContext.isTrapUrl(href)) return;
		interceptLog('step 1: <a> link click intercepted', { href, download: a.hasAttribute('download'), isTrusted: e.isTrusted });
		e.preventDefault();
		e.stopPropagation();
		const pageUrl = location.href.split('#')[0];
		const mediafireFormats = mf?.formatsForAnchor?.(a);
		const preloaded = mediafireFormats || ((a.hasAttribute('download') || FILE_EXT.test(href)) && !isManifestFormat({ url: href })
			? (omni?.renameInterceptFormats?.(formatsFromDownloadAnchor(a)) || formatsFromDownloadAnchor(a))
			: null);
		const listUrl = resolveInterceptListUrl(pageUrl, resolveDownloadUrl(href, a) || href);
		interceptLog('step 2: opening format menu from link click', { listUrl, preloaded: !!preloaded });
		openFormatMenu(listUrl, a, a, preloaded || undefined, {
			href,
			download: a.getAttribute('download'),
			target: a.target,
			rel: a.rel,
			referrerPolicy: a.referrerPolicy
		});
	}, true);

	function scheduleScan() {
		if (!captureActive()) return;
		if (scanTimer !== null) return;
		const debounceMs = activeSite?.getScanDebounceMs?.() ?? 100;
		scanTimer = setTimeout(() => {
			scanTimer = null;
			if (!captureActive()) return;
			pruneBadges();
			watchBudget = activeSite?.getWatchBudget?.() ?? 80;
			const batch = pendingMutations.splice(0);
			const overlay = findMediaOverlay();
			const addedNodes = [];
			for (const m of batch) {
				if (m.type === 'attributes') {
					const target = m.target.tagName === 'SOURCE' ? m.target.parentElement : m.target;
					if (capturesNetworkMedia() && target?.matches('video, audio, iframe')) processMediaElement(target);
					else if (target) addedNodes.push(target);
				} else if (capturesNetworkMedia() && m.target.matches?.('video, audio')) {
					processMediaElement(m.target);
				}
				for (const node of m.addedNodes) {
					if (node.nodeType === 1 && node.isConnected) addedNodes.push(node);
				}
				// Feed virtualization (YouTube/Instagram infinite scroll) detaches cards
				// outright; unobserve them so mediaIo/cardIo/igCardIo don't hold dead refs.
				for (const node of m.removedNodes) {
					if (node.nodeType === 1 && !node.isConnected) resetScanStateDeep(node);
				}
			}
			if (!activeSite?.handleMutationNodes?.(addedNodes, overlay)) {
				for (const node of addedNodes) {
					if (overlay && !overlay.contains(node) && node !== overlay) continue;
					scanSubtree(node);
					if (watchBudget <= 0) break;
				}
				if (overlay) scanSubtree(overlay);
			}
			scheduleBadgeLayout();
		}, debounceMs);
	}

	function resetPageCapture() {
		suspendCapture();
		resumeCapture();
	}
	const siteContext = {

		captureActive,
		placeBadge,
		removeBadge,
		dismissBadge,
		isDismissedBadge,
		shouldAttemptBadge,
		dismissedBadges,
		badges,
		badgeKeys,
		normalizeBadgeKey,
		SCANNED_ATTR,
		CARD_WATCH_ATTR,
		BADGE_MARGIN_PX,
		isNearViewport,
		shouldStartPrefetch,
		closeMenu,
		showVeloceToast,
		resetScanStateDeep,
		cardIo,
		igCardIo,
		watchElement,
		isSocialFeedPage,
		isDedicatedMediaPage,
		visibleMediaRect,
		clipRectToViewport,
		mediaVisibleRect,
		visiblePlayerRect,
		sendMessage: safeSendMessage,
		findMediaOverlay,
		cardViewportScore,
		eagerPrefetch,
		isHttpUrl,
		isBrowserOnlyUrl,
		CDN_IMAGE,
		setPrefetchFocus,
		setReelsPrefetchFocus: setPrefetchFocus,
		interceptLog,
		openFormatMenu,
		openBatchDialog,
		openBrowserDownloadReview: (anchor, url, fileName, continueInBrowser, sizeLabel, coordinatorLink) => openFormatMenu(
			location.href.split('#')[0], anchor, anchor,
			[{ url, fileName, kind: 'direct', browserDownload: true, continueInBrowser, sizeLabel, coordinatorLink }]
		),
		formatsFromDownloadAnchor,
		get coordinatorOnline() { return coordinatorOnline; },
		invokeScan: () => scan(),
		resetPageCapture,
		processDirectLink,
		observeRoot,
		isEncrypted: (element) => element.mediaKeys || encryptedPlayers.has(element),
		isTrapUrl: (url) => /\/(?:redirect|graphql)(?:[/?#]|$)/i.test(url) || /\/api\//i.test(url) && !mediaFormat(url)
	};
	initSiteHandlers(siteContext);
	teardownFns.push(() => activeSite?.disconnect?.(), () => navigationCleanup?.());
	teardownFns.push(watchNavigation(() => {
		if (activeSite?.id === siteId(new URL(location.href))) return;
		suspendCapture();
		initSiteHandlers(siteContext);
		resumeCapture();
	}));

	captureObserver = new MutationObserver((mutations) => {
		if (!captureActive()) return;
		for (const mutation of mutations) {
			if (mutation.type === 'attributes') {
				const playerChange = (od?.isHost?.() || anikoto?.isHost()) && mutation.target.tagName === 'IFRAME';
				const tiktokCardChange = activeSite?.id === 'tiktok' && mutation.target.matches?.('a, video, source');
				const mediafireChange = mf?.isFilePage?.() &&
					mutation.target.closest?.('#downloadButton, #click_download, .download_link, .dl-info, #download-btn, .download-section, .dl-btn-wrap');
				if (!capturesNetworkMedia() && !playerChange && !tiktokCardChange && !mediafireChange && !gd?.isHost?.()) continue;
			} else if (![...mutation.addedNodes, ...mutation.removedNodes].some((node) => node.nodeType === 1)) {
				continue;
			}
			pendingMutations.push(mutation);
		}
		if (pendingMutations.length) scheduleScan();
	});
	requestForegroundState();

	window.__veloceContentAlive = extensionAlive;
	window.__veloceContentTeardown = () => {
		setNetworkCapture(false);
		extensionDead = true;
		stopExtensionTimers();
		host.remove();
		reloadBannerEl?.remove();
		for (const fn of teardownFns) {
			try { fn(); } catch { /* ignore */ }
		}
	};
})();
