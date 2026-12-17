/** Platform signature for format listing and download routing. */
export type MediaSource =
	| 'youtube'
	| 'instagram'
	| 'tiktok'
	| 'twitter'
	| 'mediafire'
	| 'anikoto'
	| 'opendrive'
	| 'googledrive'
	| 'omnisave'
	| 'direct'
	| 'generic';

export type FormatKind = 'direct' | 'progressive' | 'adaptive' | 'manifest';

export function isSeasonFolderName(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 100 &&
		value === value.trim() && !/[<>:"/\\|?*\u0000-\u001f]|\.$/.test(value) &&
		!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

export function anikotoEpisodeUrl(value: unknown): string | undefined {
	if (typeof value !== 'string' || !URL.canParse(value)) return;
	const url = new URL(value);
	if (url.protocol === 'https:' && detectMediaSource(url.href) === 'anikoto' &&
		/^\/watch\/[a-z0-9_-]+(?:\/ep-[0-9.]+)?\/?$/i.test(url.pathname) && !url.username && !url.password) {
		return url.origin + url.pathname + url.search;
	}
}

export function megaPlayOrigin(referer?: string | null): string | undefined {
	if (!referer || !URL.canParse(referer)) return;
	const url = new URL(referer);
	if (url.protocol === 'https:' && url.hostname === 'megaplay.buzz' && url.pathname.startsWith('/stream/')) {
		return url.origin + '/';
	}
}

// Persist the quality with the queued manifest URL. The fragment stays local to Veloce.
export function anikotoHlsSelection(value: string): { url: string; height: number } | undefined {
	const url = URL.parse(value);
	const height = /^#veloce-height=([1-9]\d{1,3})$/.exec(url?.hash ?? '')?.[1];
	if (!height || url?.protocol !== 'https:' || !/\.m3u8$/i.test(url.pathname)) return;
	return { url: value.slice(0, value.lastIndexOf('#')), height: Number(height) };
}

export function downloadSourcePage(url: string, referer?: string | null, sourcePage?: string | null): string {
	return sourcePage || (isManifestFormatUrl(url) && megaPlayOrigin(referer) ? 'https://anikototv.bz/home' : url);
}

export const hostIs = (host: string, domain: string): boolean => host === domain || host.endsWith('.' + domain);
const FILE_PATH = /\.(?:mp4|mkv|webm|avi|mov|m4v|ogv|mp3|wav|flac|ogg|opus|m4a|zip|rar|7z|tar|gz|bz2|pdf|png|jpe?g|gif|webp|svg|iso|xml|txt|csv|json|md|yaml|yml|html|css|js|ts)$/i;

export function detectMediaSource(url: string): MediaSource {
	const parsed = URL.parse(url);
	if (!parsed || !/^https?:$/.test(parsed.protocol)) return 'generic';
	const host = parsed.hostname;
	if (hostIs(host, 'youtube.com') || host === 'youtu.be') return 'youtube';
	if (hostIs(host, 'instagram.com')) return 'instagram';
	if (hostIs(host, 'tiktok.com')) return 'tiktok';
	if (hostIs(host, 'twitter.com') || hostIs(host, 'x.com')) return 'twitter';
	if (hostIs(host, 'mediafire.com')) return 'mediafire';
	if (host === 'anikototv.bz' || host === 'www.anikototv.bz') return 'anikoto';
	if (host === 'drive.google.com' || host === 'drive.usercontent.google.com') return 'googledrive';
	if (hostIs(host, 'opendrive.com') || host === 'od.lk') return 'opendrive';
	if (/(?:^|\.)(?:moviebox|netfilm)\.[a-z]+$/.test(host) ||
		hostIs(host, 'movieboxhd.net') || hostIs(host, 'videodownloader.site') || hostIs(host, 'aoneroom.com')) return 'omnisave';
	return FILE_PATH.test(parsed.pathname) && !(hostIs(host, 'github.com') && parsed.pathname.includes('/blob/')) ? 'direct' : 'generic';
}

const MEDIA_TYPES = new Map(Object.entries({
	'video/mp4': '.mp4', 'video/webm': '.webm', 'video/ogg': '.ogv', 'video/quicktime': '.mov',
	'video/x-matroska': '.mkv', 'audio/mp4': '.m4a', 'audio/webm': '.webm', 'audio/mpeg': '.mp3',
	'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/wav': '.wav', 'audio/flac': '.flac'
}));

export function classifyMediaType(header: string): { kind: 'direct' | 'manifest'; ext: string } | null {
	const type = header.split(';')[0].trim().toLowerCase();
	if (['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'application/dash+xml'].includes(type)) {
		return { kind: 'manifest', ext: '.mp4' };
	}
	const ext = MEDIA_TYPES.get(type);
	return ext ? { kind: 'direct', ext } : null;
}

export function youtubeProgressiveItag(value: string | undefined): string | null {
	const url = value ? URL.parse(value) : null;
	if (url?.protocol !== 'https:' || url.username || url.password ||
		!/(?:^|\.)googlevideo\.com$/i.test(url.hostname) || url.pathname !== '/videoplayback') return null;
	const id = url.searchParams.get('itag');
	return id && /^[0-9]{1,5}$/.test(id) ? id : null;
}

export function isManifestFormatUrl(url: string): boolean {
	if (!url) return false;
	const u = url.toLowerCase();
	try {
		const host = new URL(url).hostname.toLowerCase();
		// YouTube HLS/DASH host — playlist body must never be fed to core_engine as a file.
		if (host === 'manifest.googlevideo.com' || host.endsWith('.manifest.googlevideo.com')) {
			return true;
		}
	} catch {
		/* ignore */
	}
	return (
		u.includes('.m3u8') ||
		u.includes('.mpd') ||
		u.includes('/manifest/') ||
		u.includes('playlist_type') ||
		/\bformat=m3u8/i.test(u)
	);
}

/** True for /p/, /reel/, /tv/, /stories/… — not the Instagram homepage or profile root. */
export function isInstagramMediaPageUrl(url: string): boolean {
	try {
		const u = new URL(url);
		if (!hostIs(u.hostname, 'instagram.com')) return false;
		return /\/(p|reel|reels|tv|stories)\//i.test(u.pathname);
	} catch {
		return false;
	}
}

export function inferFormatKind(formatUrl: string, protocol?: string): FormatKind {
	const p = (protocol || '').toLowerCase();
	if (isManifestFormatUrl(formatUrl) || p.includes('m3u8') || p.includes('dash')) {
		return 'manifest';
	}
	if (p.includes('http') && !p.includes('m3u8')) return 'progressive';
	return 'progressive';
}

export function isDnsFailure(error: string): boolean {
	return /failed to resolve|failure in name resolution|getaddrinfo|name or service not known/i.test(error);
}

/** User-facing error — always matched to the URL's platform, never a generic cross-site message. */
export function failReasonForSource(source: MediaSource, lastErr?: string): string {
	const err = (lastErr || '').toLowerCase();
	if (source === 'googledrive') return 'Open the file in Google Drive and use its Download button while signed in.';
	if (source === 'opendrive') return 'Open the OpenDrive player and retry from its Veloce badge.';
	if (source === 'omnisave') return 'Open Download Options in the video player and select a download link.';
	if (source === 'mediafire') return 'Open the MediaFire file page and retry when its Download button is available.';
	if (source === 'anikoto') {
		return 'Open the Anikoto episode, select a server, and click the in-player Veloce badge.';
	}

	if (source === 'instagram') {
		if (err.includes('secretstorage') || err.includes('failed to decrypt')) {
			// yt-dlp (bundled Python tool) decrypts Chrome cookies — not Veloce TS/Rust.
			return 'Cannot read Chrome login cookies for Instagram (yt-dlp). Log in to Instagram in Firefox and retry the badge.';
		}
		if (err.includes('cookies database') || err.includes('could not find')) {
			return 'Could not read browser cookies for Instagram. Log in to Instagram in Firefox, then retry the Veloce badge.';
		}
		if (err.includes('empty media')) {
			return 'Instagram blocked yt-dlp for this post. Stay logged in to Instagram in Firefox or Chrome, reload the post, then click the Veloce badge again. Image-only posts have no video.';
		}
		if (err.includes('story') || err.includes('stories')) {
			return 'Instagram story extraction failed. Stay logged in, open the video story, then click the Veloce badge. Photo-only stories have no video stream.';
		}
		if (err.includes('video-with-audio') || err.includes('dash-only') || err.includes('silent')) {
			return 'Instagram only offered silent video streams for this post. Stay logged in, reload, and retry — or try another reel.';
		}
		return 'Instagram returned no formats. Log in to Instagram in Firefox, reload the page, and retry.';
	}

	if (source === 'youtube') {
		if (isDnsFailure(err)) {
			return 'Veloce could not resolve YouTube’s address. Check your network or DNS, then retry the badge.';
		}
		if (
			err.includes('challenge solving') ||
			err.includes('signature solving') ||
			err.includes('only images are available')
		) {
			return 'YouTube blocked format extraction (JS challenge). Ensure Node.js is installed on your system, restart the Veloce backend, then retry from the badge.';
		}
		if (err.includes('requested format is not available')) {
			return 'YouTube returned no progressive formats for this video. Retry with the Veloce badge — the backend will try alternate player clients.';
		}
		if (err.includes('not available') || err.includes('private')) {
			return 'YouTube reports this video is unavailable (region, sign-in, or age gate). Open it in your browser, sign in if needed, then retry from the Veloce badge.';
		}
		return 'YouTube returned no formats. Sign in to YouTube in Chrome and retry.';
	}

	if (source === 'tiktok') {
		return 'TikTok returned no formats. Open the video in your browser while logged in, then retry.';
	}

	if (source === 'twitter') {
		return 'X/Twitter returned no formats. Open the post in your browser while logged in, then retry.';
	}

	if (lastErr) {
		return lastErr.length > 240 ? `${lastErr.slice(0, 237)}…` : lastErr;
	}

	return 'No downloadable formats found for this URL.';
}

export function failCacheTtlMs(source: MediaSource, urlKey: string): number {
	if (source === 'instagram' || /instagram\.com/i.test(urlKey)) return 5 * 60 * 1000;
	return 90 * 1000;
}
/** A local quality selection, stripped before sending the watch URL to yt-dlp. */
export function youtubeHeightSelection(value: string): { url: string; height: number } | undefined {
	const url = URL.parse(value);
	const selected = /^#veloce-height=([1-9]\d{1,3})$/.exec(url?.hash ?? '');
	if (!url || !selected || detectMediaSource(value) !== 'youtube') return;
	const base = value.slice(0, value.lastIndexOf('#'));
	return { url: base, height: Number(selected[1]) };
}
