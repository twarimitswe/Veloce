(function () {
	const playerSelector = 'iframe.tabframe[src*="/player/"]';

	window.__veloceRegisterSite?.('opendrive', (ctx) => {
		const { captureActive, visiblePlayerRect, normalizeBadgeKey, placeBadge, removeBadge, shouldAttemptBadge, openBrowserDownloadReview } = ctx;
		const frameKeys = new WeakMap();
		const isHost = () => /^(?:[a-z0-9-]+\.)*opendrive\.com$|^od\.lk$/i.test(location.hostname);

		function playerUrl(frame) {
			if (!frame.matches?.(playerSelector) || !URL.canParse(frame.src)) return null;
			const url = new URL(frame.src);
			return url.protocol === 'https:' && url.origin === location.origin &&
				/^\/player\/[a-z0-9_-]+\/?$/i.test(url.pathname) ? url : null;
		}

		function isElementForeground(frame) {
			if (frame.tagName !== 'IFRAME') return null;
			if (!frame.isConnected || !playerUrl(frame)) return false;
			const rect = visiblePlayerRect(frame);
			if (!rect || rect.width < 120 || rect.height < 80) return false;
			return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === frame;
		}

		function processFrame(frame) {
			if (!captureActive()) return;
			const player = playerUrl(frame);
			const key = player ? normalizeBadgeKey(player.href) : null;
			const previous = frameKeys.get(frame);
			if (previous && previous !== key) {
				removeBadge(previous);
				frameKeys.delete(frame);
			}
			if (!player || !shouldAttemptBadge(key, frame)) return;
			const download = new URL(player.pathname.replace(/^\/player\//, '/download/'), player);
			const folder = player.searchParams.get('folder_id');
			if (folder) download.searchParams.set('folder_id', folder);

			if (placeBadge(player.href, frame, player.href, false, () => {
				openBrowserDownloadReview(frame, download.href, 'OpenDrive file', undefined, undefined, {
					sourceUrl: player.href,
					directUrl: download.href
				});
			})) {
				frameKeys.set(frame, key);
			}
		}

		return {
			id: 'opendrive',
			isHost,
			isElementForeground,
			processFrame,
			scan() {
				document.querySelectorAll(playerSelector).forEach(processFrame);
			},
			handleMutationNodes(nodes) {
				for (const node of nodes) {
					if (node.tagName === 'IFRAME') processFrame(node);
					else node.querySelectorAll?.(playerSelector).forEach(processFrame);
				}
			}
		};
	});
})();
