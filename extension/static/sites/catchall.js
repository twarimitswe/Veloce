(function () {
	const { mediaFormat, normalizeFormatUrl, queryOpenRoots, watchNavigation, hostIs } = globalThis.__veloceMedia;
	const playersSelector = 'video, audio, iframe[src]';

	function createMediaDetector(ctx, includeLinks = true) {
		const candidates = includeLinks ? playersSelector + ', a[href]' : playersSelector;
		const resources = new Map();
		const players = new Set();
		const anchors = new WeakMap();
		const embeddedMedia = new WeakSet();
		const encryptedMedia = new WeakSet();
		let shadowRoots = new WeakSet();

		function networkFormats(player) {
			for (const item of players) if (!item.isConnected) players.delete(item);
			if (players.size !== 1 || !players.has(player)) return [];
			const now = Date.now();
			const formats = [...resources.values()].filter((item) => now - item.time < 15_000);
			const manifests = formats.filter((item) => item.format.kind === 'manifest');
			const available = manifests.length ? manifests : formats;
			return available.length === 1 ? [available[0].format] : [];
		}

		function processMediaElement(element) {
			if (element.matches('a[href]')) return includeLinks ? ctx.processDirectLink(element) : null;
			const frame = element.matches('iframe[src]');
			const media = frame ? element.contentDocument?.querySelector('video, audio') : element;
			const player = media?.matches('video, audio');
			if (!player && !frame) return null;
			const source = media?.currentSrc || media?.src || element.src;
			if (frame && player && !embeddedMedia.has(media)) {
				embeddedMedia.add(media);
				media.addEventListener('encrypted', () => {
					encryptedMedia.add(media);
					const badge = anchors.get(element);
					if (badge) ctx.removeBadge(badge.key);
				}, { once: true });
			}
			if (player && (ctx.isEncrypted(media) || encryptedMedia.has(media) || media.srcObject || media.networkState === 3)) {
				const badge = anchors.get(element);
				if (badge) ctx.removeBadge(badge.key);
				players.delete(element);
				return null;
			}
			const declared = player ? [...media.querySelectorAll(':scope > source[src]')] : [];
			const selected = declared.find((child) => child.src === source);
			const formats = [mediaFormat(source, selected?.type)];
			for (const child of declared) {
				const manifest = /mpegurl|dash\+xml/i.test(child.type);
				if (!child.type || manifest || media.canPlayType(child.type)) formats.push(mediaFormat(child.src, child.type));
			}
			if (!frame && player && /^(blob:|mediastream:)/i.test(source)) {
				players.add(element);
				if (element.readyState >= 1 && element.networkState !== 3) formats.push(...networkFormats(element));
			} else {
				players.delete(element);
			}
			const seen = new Set();
			const available = formats.filter((format) => format && !ctx.isTrapUrl(format.url) &&
				!seen.has(format.url) && seen.add(format.url));
			const embed = frame && URL.parse(element.src);
			const youtube = embed && /^https?:$/.test(embed.protocol) &&
				(hostIs(embed.hostname, 'youtube.com') || embed.hostname === 'www.youtube-nocookie.com') &&
				/^\/embed\/([\w-]+)$/.exec(embed.pathname)?.[1];
			const selectedUrl = player && media.readyState >= 1 && media.networkState !== 3 && URL.parse(source);
			const pageMedia = selectedUrl && /^https?:$/.test(selectedUrl.protocol) && !ctx.isTrapUrl(selectedUrl.href)
				? normalizeFormatUrl(selectedUrl.href) : null;
			const key = available[0]?.url || pageMedia || (youtube ? 'https://www.youtube.com/watch?v=' + youtube : null);
			const previous = anchors.get(element);
			if (previous && previous.key !== key) ctx.removeBadge(previous.key);
			if (!key || !ctx.shouldAttemptBadge(key, element)) return null;
			anchors.set(element, { key, formats: available });
			if (!ctx.placeBadge(key, element, key, false, () => {
				if (media && (ctx.isEncrypted(media) || encryptedMedia.has(media))) return;
				ctx.openFormatMenu(key, element, null, anchors.get(element)?.formats);
			})) return null;
			return key;
		}

		function scanSubtree(root) {
			for (const element of queryOpenRoots(root, candidates)) {
				const tree = element.getRootNode();
				if (tree.host && !shadowRoots.has(tree)) {
					shadowRoots.add(tree);
					ctx.observeRoot(tree);
				}
				if (!ctx.watchElement(element)) break;
			}
			return true;
		}

		return {
			id: 'catchall',
			scan: () => scanSubtree(document.documentElement),
			scanSubtree,
			processMediaElement,
			receiveResource(url, mime) {
				const format = mediaFormat(url, mime);
				if (!format || ctx.isTrapUrl(url)) return;
				resources.set(normalizeFormatUrl(url), { format, time: Date.now() });
				if (resources.size > 20) resources.delete(resources.keys().next().value);
				for (const player of players) processMediaElement(player);
			},
			reset() { resources.clear(); players.clear(); shadowRoots = new WeakSet(); },
			hookNavigation() {
				return watchNavigation(() => {
					resources.clear();
					players.clear();
					ctx.resetPageCapture();
				});
			}
		};
	}
	globalThis.__veloceCreateMediaDetector = createMediaDetector;
	globalThis.__veloceRegisterSite('catchall', createMediaDetector);
})();
