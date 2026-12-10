(function () {
	const playerSelector = '#player-wrapper #player iframe[src], #player-wrapper #player video';
	const placeholderSelector = '#player-wrapper #player';
	const serverSelector = '#w-servers li[data-link-id]';
	const catalogSelector = '.ani.poster > a[href*="/watch/"]';
	const downloadSelector = '#downloadModalBody a[href]';
	const episodePath = /^\/watch\/[a-z0-9_-]+(?:\/ep-[0-9.]+)?\/?$/i;
	const fileType = /\.(mp4|m4v|webm|mkv|mov|srt|vtt|ass|zip)$/i;
	const manifestType = /\.(?:m3u8|mpd)$/i;

	window.__veloceRegisterSite?.('anikoto', (ctx) => {
		const { captureActive, clipRectToViewport, visiblePlayerRect, placeBadge, removeBadge,
			shouldAttemptBadge, openFormatMenu, showVeloceToast, sendMessage } = ctx;
		const isHost = () => /^(?:www\.)?anikototv\.bz$/i.test(location.hostname);
		let playerBadge;
		let lastFrame;
		let playerRequest;

		function batchActions() {
			const send = (allSeasons, stop = false) => sendMessage({
				type: 'VELOCE_ANIKOTO_BATCH', allSeasons, stop
			}, (response) => {
				showVeloceToast(response?.error || (response?.ok
					? (stop ? 'Stopped preparing more episodes.' : 'Preparing episodes for the Veloce queue…')
					: 'Reconnect Veloce and try again.'), Boolean(response?.error || !response?.ok));
			});
			return [
				{ label: 'Download all episodes', action: () => send(false) },
				{ label: 'Download linked seasons', action: () => send(true) },
				{ label: 'Stop preparing episodes', action: () => send(false, true) }
			];
		}

		function format(href, label, type, referer, nativeLink) {
			const url = URL.parse(href, location.href);
			if (!url || url.protocol !== 'https:' || url.username || url.password) return null;
			const manifest = manifestType.test(url.pathname);
			const ext = fileType.exec(url.pathname)?.[0] || (type === 'mp4' || type === 'video/mp4' ? '.mp4' : '');
			const title = document.querySelector('h1')?.textContent.trim() ||
				document.title.replace(/\s+-\s+Anikoto\s*$/i, '').trim();
			return {
				id: url.href, label: label || 'Video', url: url.href, source: 'anikoto',
				kind: manifest ? 'manifest' : 'direct', ext: manifest ? '.mp4' : ext,
				fileName: title + (label ? ' - ' + label : '') + (manifest ? '.mp4' : ext),
				browserDownload: Boolean(nativeLink && !ext && !manifest),
				continueInBrowser: nativeLink ? () => window.open(url.href, nativeLink.target || '_self', 'noopener') : undefined,
				streamUrl: manifest ? url.href : undefined, referer
			};
		}

		function siteFormats() {
			const rows = [...document.querySelectorAll(downloadSelector)].map((a) =>
				format(a.href, a.textContent.trim(), '', location.href, a));
			// The site uses this data to render its normal Download dialog.
			for (const control of document.querySelectorAll('#w-servers [download-data]')) {
				try {
					const data = control.getAttribute('download-data');
					if (!data || data.length > 64_000) continue;
					const links = JSON.parse(atob(data));
					if (!Array.isArray(links)) continue;
					for (const entry of links.slice(0, 60)) {
						if (typeof entry?.url !== 'string' || !entry.url) continue;
						rows.push(format(entry.url, typeof entry.name === 'string' ? entry.name.trim() : '', '', location.href, { target: '_blank' }));
					}
				} catch { /* The live Download dialog can still supply these links. */ }
			}
			return rows.filter(Boolean);
		}

		function preparePlayer() {
			const wrapper = document.querySelector('#w-media');
			if (!wrapper) return Promise.resolve(null);
			return new Promise((resolve) => {
				let selected = false;
				const finish = (player) => {
					observer.disconnect();
					clearTimeout(timeout);
					resolve(player);
				};
				const inspect = () => {
					const player = wrapper.querySelector(playerSelector);
					if (player) return finish(player);
					if (selected) return;
					const server = [...wrapper.querySelectorAll(serverSelector)].find((item) => item.getClientRects().length);
					if (server) {
						selected = true;
						server.click();
					}
				};
				const observer = new MutationObserver(inspect);
				const timeout = setTimeout(() => finish(null), 4500);
				observer.observe(wrapper, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
				inspect();
			});
		}

		async function openPlayer(anchor, source) {
			const player = document.querySelector(playerSelector);
			let rows = siteFormats();
			if (!player && !rows.length) {
				if (playerRequest) return;
				showVeloceToast('Loading the Anikoto player…');
				playerRequest = preparePlayer();
				const ready = await playerRequest;
				playerRequest = null;
				if (location.href.split('#')[0] !== source || !captureActive()) return;
				if (ready) return openPlayer(ready, source);
				openFormatMenu(source, anchor, anchor, batchActions());
				return;
			}
			const frameUrl = player?.tagName === 'IFRAME' ? player.src : null;
			if (frameUrl) {
				const info = await new Promise((resolve) => sendMessage({
					type: 'VELOCE_ANIKOTO_PLAYER_SOURCES', frameUrl
				}, resolve));
				if (!player.isConnected || player.src !== frameUrl || location.href.split('#')[0] !== source) return;
				if (info?.encrypted) {
					showVeloceToast('This player uses encrypted media.', true);
					return;
				}
				for (const entry of info?.sources ?? []) {
					const row = format(entry.url, entry.label, entry.type, frameUrl);
					if (row?.ext) rows.push(row);
				}
			} else if (player && !player.mediaKeys && !player.srcObject) {
				const href = player.currentSrc || player.src;
				const row = href && format(href, 'Video', '', source);
				if (row?.ext) rows.push(row);
			}
			if (rows.length) {
				const seen = new Set();
				rows = rows.filter((row) => !seen.has(row.url) && seen.add(row.url));
				openFormatMenu(source, player || anchor, player || anchor, [...rows, ...batchActions()]);
			} else {
				openFormatMenu(source, player || anchor, player || anchor, batchActions());
			}
		}

		const catalogObserver = isHost() ? new IntersectionObserver((entries) => {
			for (const { target, isIntersecting } of entries) {
				if (!isIntersecting || !captureActive() || !target.isConnected) continue;
				const url = URL.parse(target.href);
				if (!url || url.origin !== location.origin || !episodePath.test(url.pathname)) continue;
				if (shouldAttemptBadge(url.href, target) && placeBadge(url.href, target, url.href, false, () => location.assign(url.href))) {
					target.setAttribute(ctx.SCANNED_ATTR, '1');
				}
				catalogObserver.unobserve(target);
			}
		}) : null;

		function scan() {
			if (!captureActive()) return;
			if (location.pathname === '/' || location.pathname === '/home') {
				document.querySelectorAll(catalogSelector).forEach((a) => {
					if (!a.hasAttribute(ctx.SCANNED_ATTR)) catalogObserver?.observe(a);
				});
				return true;
			}
			if (!episodePath.test(location.pathname)) return;
			const player = document.querySelector(playerSelector) || document.querySelector(placeholderSelector);
			const source = location.href.split('#')[0];
			if (playerBadge && (playerBadge !== source || lastFrame !== player)) removeBadge(playerBadge);
			lastFrame = player;
			if (player && shouldAttemptBadge(source, player) && placeBadge(source, player, source, false, () => void openPlayer(player, source))) {
				playerBadge = source;
				player.setAttribute(ctx.SCANNED_ATTR, '1');
			}
		}

		return {
			id: 'anikoto',
			isHost,
			scan,
			isPlayerPlaceholder: (element) => element?.matches?.(placeholderSelector) === true,
			disconnect: () => catalogObserver?.disconnect(),
			isElementForeground(element) {
				if (element.matches(playerSelector + ', ' + placeholderSelector)) return Boolean(visiblePlayerRect(element));
				if (element.matches(catalogSelector)) return Boolean(clipRectToViewport(element.getBoundingClientRect()));
				return null;
			},
			handleMutationNodes(nodes) {
				const selector = playerSelector + ', ' + placeholderSelector + ', ' + catalogSelector;
				if (nodes.some((node) => node.matches?.(selector) || node.querySelector?.(selector))) scan();
			},
			handleDocumentClick(event) {
				if (!captureActive() || event.defaultPrevented || event.button !== 0 ||
					event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
				const link = event.target.closest?.(downloadSelector);
				const row = link && format(link.href, link.textContent.trim(), '', location.href, link);
				if (!row) return false;
				event.preventDefault();
				event.stopImmediatePropagation();
				openFormatMenu(location.href.split('#')[0], link, link, [row]);
				return true;
			}
		};
	});
})();
