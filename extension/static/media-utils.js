(function () {
	const hostIs = (host, domain) => host === domain || host.endsWith('.' + domain);
	const sites = [
		['youtube', (h) => hostIs(h, 'youtube.com') || h === 'youtu.be'],
		['instagram', (h) => hostIs(h, 'instagram.com')],
		['tiktok', (h) => hostIs(h, 'tiktok.com')],
		['twitter', (h) => hostIs(h, 'x.com') || hostIs(h, 'twitter.com')],
		['mediafire', (h) => hostIs(h, 'mediafire.com')],
		['omnisave', (h) => /(?:^|\.)(?:moviebox|netfilm)\.[a-z]+$/.test(h) || hostIs(h, 'movieboxhd.net') || hostIs(h, 'videodownloader.site') || hostIs(h, 'aoneroom.com')],
		['opendrive', (h) => hostIs(h, 'opendrive.com') || h === 'od.lk'],
		['googledrive', (h, p) => (h === 'drive.google.com' && /^\/file\/(?:u\/\d+\/)?d\/[\w-]+\/(?:view|preview)\/?$/i.test(p)) ||
			(h === 'drive.usercontent.google.com' && p === '/download')],
		['anikoto', (h) => h === 'anikototv.bz' || h === 'www.anikototv.bz']
	];

	function siteId(url) {
		return sites.find(([, matches]) => matches(url.hostname, url.pathname))?.[0] || 'catchall';
	}

	function normalizeFormatUrl(value) {
		const url = URL.parse(value);
		if (!url) return value;
		url.hash = '';
		const host = url.hostname;
		if (host === 'youtu.be') {
			const id = url.pathname.split('/').filter(Boolean)[0];
			if (id) return 'https://www.youtube.com/watch?v=' + id;
		}
		if (hostIs(host, 'youtube.com')) {
			const short = /^\/shorts\/([^/]+)/.exec(url.pathname)?.[1];
			if (short) return 'https://www.youtube.com/shorts/' + short;
			const video = url.pathname === '/watch' && url.searchParams.get('v');
			if (video) return 'https://www.youtube.com/watch?v=' + video;
		}
		if (hostIs(host, 'instagram.com')) {
			url.search = '';
			url.pathname = url.pathname.replace(/\/reels\//i, '/reel/').replace(/\/+$/, '');
		}
		if (hostIs(host, 'tiktok.com')) {
			const video = /^(\/@[^/]+\/video\/\d+)(?:\/|$)/.exec(url.pathname)?.[1];
			if (video) return 'https://www.tiktok.com' + video;
		}
		if (hostIs(host, 'x.com') || hostIs(host, 'twitter.com')) {
			const status = /^(\/[\w]{1,15}\/status\/\d+)(?:\/|$)/.exec(url.pathname)?.[1];
			if (status) return 'https://x.com' + status;
		}
		return url.href;
	}

	function sanitizeName(value) {
		return String(value || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
	}

	function hasAddedElement(nodes, selector) {
		return nodes.some((node) => node.matches?.(selector) || node.querySelector?.(selector));
	}

	function urlLeaf(value) {
		const leaf = URL.parse(value)?.pathname.split('/').filter(Boolean).at(-1) || '';
		try { return decodeURIComponent(leaf); } catch { return leaf; }
	}

	const fileExtension = /\.[a-z0-9]{1,12}$/i;
	const mediaExtension = /\.(?:mp4|m4v|webm|ogv|mov|mkv|mp3|m4a|ogg|opus|wav|flac)$/i;
	const extensions = new Map(Object.entries({
		'video/mp4': '.mp4', 'video/webm': '.webm', 'video/ogg': '.ogv', 'video/quicktime': '.mov',
		'video/x-matroska': '.mkv', 'audio/mp4': '.m4a', 'audio/webm': '.webm', 'audio/mpeg': '.mp3',
		'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/wav': '.wav', 'audio/flac': '.flac'
	}));
	const manifests = new Set(['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'application/dash+xml']);

	function mediaFormat(value, contentType) {
		const url = URL.parse(value);
		if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
		const mime = contentType?.split(';')[0].trim().toLowerCase();
		const manifest = manifests.has(mime) || /\.(?:m3u8|mpd)$/i.test(url.pathname);
		const ext = manifest ? '.mp4' : extensions.get(mime) || mediaExtension.exec(url.pathname)?.[0];
		if (!ext) return null;
		const kind = manifest ? 'manifest' : 'direct';
		const normalized = normalizeFormatUrl(url.href);
		return { id: normalized, url: normalized, ext, kind, label: manifest ? 'Stream' : ext.slice(1).toUpperCase(),
			...(manifest ? { streamUrl: normalized, manifestMime: mime } : {}) };
	}

	// Visit open shadow trees without treating the shadow host as a media element.
	function* queryOpenRoots(root, selector) {
		if (root.matches?.(selector)) yield root;
		if (root.shadowRoot) yield* queryOpenRoots(root.shadowRoot, selector);
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
		for (let element = walker.nextNode(); element; element = walker.nextNode()) {
			if (element.matches(selector)) yield element;
			if (element.shadowRoot) yield* queryOpenRoots(element.shadowRoot, selector);
		}
	}

	const navigationHandlers = new Set();
	let stopNavigation;
	function watchNavigation(onChange) {
		navigationHandlers.add(onChange);
		if (!stopNavigation) {
			let previous = location.href;
			const update = () => {
				if (previous === location.href) return;
				const from = previous;
				previous = location.href;
				for (const listener of [...navigationHandlers]) {
					if (navigationHandlers.has(listener)) listener(from);
				}
			};
			const methods = ['pushState', 'replaceState'].map((name) => {
				const native = history[name];
				const wrapper = function (...args) {
					const result = native.apply(this, args);
					update();
					return result;
				};
				history[name] = wrapper;
				return () => { if (history[name] === wrapper) history[name] = native; };
			});
			window.addEventListener('popstate', update);
			window.addEventListener('yt-navigate-finish', update);
			window.navigation?.addEventListener('currententrychange', update);
			stopNavigation = () => {
				window.removeEventListener('popstate', update);
				window.removeEventListener('yt-navigate-finish', update);
				window.navigation?.removeEventListener('currententrychange', update);
				for (const restore of methods) restore();
				stopNavigation = null;
			};
		}
		return () => {
			navigationHandlers.delete(onChange);
			if (!navigationHandlers.size) stopNavigation?.();
		};
	}

	// This function runs in the tab's MAIN world via scripting.executeScript.
	// Read already exposed links and keep the signed URL intact.
	function readYouTubePlayerFormats(expectedId) {
		const currentId = location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') :
			/^\/shorts\/([\w-]+)\/?$/.exec(location.pathname)?.[1];
		if (!currentId || currentId !== expectedId) return [];
		const player = location.pathname === '/watch' ? document.querySelector('#movie_player') :
			document.querySelector('#shorts-player') || document.querySelector('ytd-reel-video-renderer[is-active] .html5-video-player');
		if (player?.querySelector('video')?.mediaKeys) return [];
		let current;
		try { current = player?.getPlayerResponse?.(); } catch { /* Use the initial page response. */ }
		const matchesVideo = (response) => response?.videoDetails?.videoId === currentId;
		const response = matchesVideo(current) ? current : globalThis.ytInitialPlayerResponse;
		if (!matchesVideo(response) || response.playabilityStatus?.status !== 'OK') return [];
		const now = Date.now() / 1000;
		const formats = new Map();
		const title = response.videoDetails.title;
		const usableStream = (entry) => {
			if (entry?.drmFamilies?.length || entry?.drmTrackType) return null;
			const url = typeof entry?.url === 'string' && URL.parse(entry.url);
			if (!url || url.protocol !== 'https:' || url.username || url.password ||
				!/(?:^|\.)googlevideo\.com$/i.test(url.hostname) || url.pathname !== '/videoplayback') return null;
			const expiry = Number(url.searchParams.get('expire'));
			return expiry && expiry <= now + 60 ? null : url;
		};
		for (const entry of Array.isArray(response.streamingData?.formats) ? response.streamingData.formats : []) {
			if (!entry?.audioQuality ||
				!Number.isSafeInteger(entry.itag) || !Number.isSafeInteger(entry.height) || entry.height <= 0) continue;
			const type = /^video\/(mp4|webm)(?:;|$)/i.exec(entry.mimeType || '');
			const url = usableStream(entry);
			if (!type || !url) continue;
			const ext = type[1].toLowerCase();
			const size = Number(entry.contentLength);
			formats.set(entry.itag, {
				id: String(entry.itag), label: `${entry.height}p ${ext.toUpperCase()}`, url: url.href, ext: '.' + ext,
				height: entry.height, source: 'youtube', kind: 'progressive', av: 'both',
				title,
				filesize: Number.isSafeInteger(size) && size > 0 ? size : undefined
			});
		}
		const adaptive = Array.isArray(response.streamingData?.adaptiveFormats) ? response.streamingData.adaptiveFormats : [];
		const heights = new Set([...formats.values()].map((format) => format.height));
		const audio = adaptive.filter((entry) => /^audio\/(?:mp4|webm)(?:;|$)/i.test(entry?.mimeType || '') && usableStream(entry));
		if (audio.length) {
			const audioSize = Math.max(...audio.map((entry) => Number(entry.contentLength) || 0));
			const page = location.pathname.startsWith('/shorts/')
				? `https://www.youtube.com/shorts/${currentId}` : `https://www.youtube.com/watch?v=${currentId}`;
			for (const entry of adaptive) {
				const height = entry?.height;
				if (!Number.isInteger(height) || height < 10 || height > 9999 || heights.has(height) ||
					!/^video\/(?:mp4|webm)(?:;|$)/i.test(entry.mimeType || '') || !usableStream(entry)) continue;
				heights.add(height);
				const id = `height-${height}`;
				const videoSize = Number(entry.contentLength);
				formats.set(id, {
					id, label: `${height}p MP4`, url: `${page}#veloce-height=${height}`, ext: '.mp4',
					height, title, source: 'youtube', kind: 'adaptive', av: 'both',
					filesize: videoSize > 0 && audioSize > 0 ? videoSize + audioSize : undefined
				});
			}
		}
		return [...formats.values()].sort((a, b) => b.height - a.height);
	}

	globalThis.__veloceMedia = { hostIs, siteId, normalizeFormatUrl, sanitizeName, urlLeaf, fileExtension, mediaFormat, queryOpenRoots, watchNavigation, hasAddedElement, readYouTubePlayerFormats };
})();
