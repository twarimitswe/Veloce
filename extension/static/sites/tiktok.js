// TikTok — feed cards (For You/profile), video permalink pages, feed-scroll prefetch.
// Badge anchor is resolved structurally (nearest ancestor holding the video's own
// permalink <a href="/@user/video/ID">), not by hit-testing a point in the card —
// TikTok's own overlay UI (like/comment/share rail, captions) blocks the center
// of the card, which breaks point hit-testing. See AGENTS.md "IG/TikTok overlays
// block center".
(function () {
	const VIDEO_URL_RE = /^\/@([\w.]+)\/video\/(\d+)\/?$/;
	const playerPlaceholder = '[data-e2e="browse-video"], [data-e2e="video-player"]';
	const FEED_CARD =
		'[data-e2e="recommend-list-item-container"], [data-e2e="explore-item"], ' +
		'[data-e2e="user-post-item"], [data-e2e="search_video-item"], ' +
		'div[class*="DivItemContainer"], article';

	function createTiktokSite(ctx) {
		const {
			captureActive,
			placeBadge,
			removeBadge,
			shouldAttemptBadge,
			badges,
			badgeKeys,
			normalizeBadgeKey,
			SCANNED_ATTR,
			CARD_WATCH_ATTR,
			BADGE_MARGIN_PX,
			isNearViewport,
			visiblePlayerRect,
			shouldStartPrefetch: coreShouldStartPrefetch,
			closeMenu,
			resetScanStateDeep,
			cardIo,
			watchElement,
			eagerPrefetch,
			setPrefetchFocus
		} = ctx;

		const pendingCards = new Set();
		const cardBadges = new WeakMap();
		let scrollFrame = 0;

		function isHost() {
			return globalThis.__veloceMedia.hostIs(location.hostname, 'tiktok.com');
		}

		function canonicalUrl(href = location.href) {
			try {
				const u = new URL(href, location.origin);
				if (!globalThis.__veloceMedia.hostIs(u.hostname, 'tiktok.com')) return null;
				const m = u.pathname.match(VIDEO_URL_RE);
				if (m) return `https://www.tiktok.com/@${m[1]}/video/${m[2]}`;
			} catch { /* ignore */ }
			return null;
		}

		function normalizeKey(url) {
			return canonicalUrl(url);
		}

		function isVideoPermalinkPage() {
			return !!canonicalUrl(location.href);
		}

		// Structural fallback when no FEED_CARD selector matches (markup drift):
		// walk ancestors until a subtree contains exactly one video-permalink anchor.
		function findCardByAnchorWalk(el) {
			let node = el?.parentElement;
			for (let i = 0; i < 10 && node; i++) {
				if (node.matches('main, body, html')) break;
				const links = cardLinks(node);
				if (links.size === 1) return node;
				if (links.size > 1) break;
				node = node.parentElement;
			}
			return null;
		}

		function findFeedCard(el) {
			return el?.closest?.(FEED_CARD) || findCardByAnchorWalk(el);
		}

		function cardLinks(card) {
			const links = new Map();
			const anchors = card.matches('a[href]') ? [card] : card.querySelectorAll('a[href*="/video/"]');
			for (const anchor of anchors) {
				const url = canonicalUrl(anchor.href);
				if (url && !links.has(url)) links.set(url, { anchor, url });
			}
			return links;
		}

		function findWatchLinkInCard(card) {
			if (!card) return null;
			const links = cardLinks(card);
			return links.size === 1 ? links.values().next().value : null;
		}

		function findVideoUrl(el) {
			const card = findFeedCard(el);
			if (card) {
				const hit = findWatchLinkInCard(card);
				if (hit) return hit.url;
			}
			if (isVideoPermalinkPage()) return canonicalUrl();
			return null;
		}

		function resolveDownloadUrl(raw, anchor) {
			if (!isHost() || !anchor) return null;
			if (ctx.isBrowserOnlyUrl(raw)) return findVideoUrl(anchor);
			return null;
		}

		function findBadgeRoot(anchor) {
			return findFeedCard(anchor) || anchor;
		}

		function shouldBadgeElement(el) {
			return !isHost() || el.tagName === 'VIDEO';
		}

		function shouldStartPrefetch(resolvedUrl, anchor) {
			return isHost() ? true : null;
		}

		function processFeedCard(card) {
			if (!captureActive() || !card) return null;
			pendingCards.delete(card);
			const hit = findWatchLinkInCard(card);
			const previous = cardBadges.get(card);
			if (previous && previous.url !== hit?.url && badges.get(previous.url)?.anchor === previous.anchor) {
				removeBadge(previous.url);
				cardBadges.delete(card);
			}
			if (!hit) return null;

			const { anchor, url } = hit;
			const urlKey = normalizeBadgeKey(url);
			const video = [...card.querySelectorAll('video')].find((media) => visiblePlayerRect(media)) || anchor;
			if (!shouldAttemptBadge?.(urlKey, video)) return null;
			const startPrefetch = coreShouldStartPrefetch(url, anchor);
			const placed = placeBadge(url, video, url, startPrefetch);
			if (!placed) {
				if (isNearViewport(card, BADGE_MARGIN_PX)) pendingCards.add(card);
				return null;
			}

			video.setAttribute(SCANNED_ATTR, '1');
			cardBadges.set(card, { url: urlKey, anchor: video });
			return url;
		}

		function processVideoPage() {
			if (!captureActive() || !isVideoPermalinkPage()) return null;
			const url = canonicalUrl();
			if (!url) return null;
			const anchor = [...document.querySelectorAll('video')].find((media) => !media.closest('aside, nav, header') && visiblePlayerRect(media)) ||
				[...document.querySelectorAll(playerPlaceholder)].find((player) => visiblePlayerRect(player)) || document.documentElement;

			const urlKey = normalizeBadgeKey(url);
			if (!shouldAttemptBadge?.(urlKey, anchor)) return null;

			const placed = placeBadge(url, anchor, url, true);
			if (!placed) return null;
			anchor.setAttribute(SCANNED_ATTR, '1');
			return url;
		}

		function processMediaElement(el) {
			const card = findFeedCard(el);
			if (card) return processFeedCard(card);
			if (isVideoPermalinkPage()) return processVideoPage();
			return null;
		}

		function scheduleScrollScan() {
			if (scrollFrame || !pendingCards.size || !captureActive()) return;
			scrollFrame = requestAnimationFrame(() => {
				scrollFrame = 0;
				for (const card of [...pendingCards]) {
					if (!card.isConnected || !isNearViewport(card, BADGE_MARGIN_PX)) pendingCards.delete(card);
					else if (isNearViewport(card, 0)) processFeedCard(card);
				}
			});
		}

		function disconnect() {
			pendingCards.clear();
			if (scrollFrame) cancelAnimationFrame(scrollFrame);
			scrollFrame = 0;
		}

		function queryFeedCards() {
			return Array.from(document.querySelectorAll(FEED_CARD));
		}

		function watchFeedCard(card) {
			if (!captureActive() || !card || card.getAttribute(CARD_WATCH_ATTR)) return;
			card.setAttribute(CARD_WATCH_ATTR, '1');
			cardIo.observe(card);
		}


		function scanFeedCards(watchBudgetRef) {
			for (const card of queryFeedCards()) {
				watchFeedCard(card);
				if (watchBudgetRef.value <= 0) continue;
				if (isNearViewport(card, BADGE_MARGIN_PX)) {
					watchBudgetRef.value--;
					processFeedCard(card);
				}
			}
		}


		function resetCapture() {
			disconnect();
			closeMenu();
			for (const key of [...badgeKeys]) removeBadge(key);
			resetScanStateDeep(document.documentElement);
		}

		function navigationKey() {
			return canonicalUrl() || `${location.pathname}${location.search}`;
		}

		function hookNavigation() {
			if (!isHost() || hookNavigation.done) return;
			hookNavigation.done = true;
			let lastKey = navigationKey();

			const onRoute = () => {
				const key = navigationKey();
				if (key === lastKey) return;
				const prevUrl = canonicalUrl(lastKey) || null;
				lastKey = key;
				resetCapture();
				if (captureActive()) {
					const url = canonicalUrl();
					if (url) {
						setPrefetchFocus?.(url, prevUrl);
						eagerPrefetch(url);
					}
					ctx.invokeScan?.();
				}
			};

			return globalThis.__veloceMedia.watchNavigation(onRoute);
		}

		function scan(watchBudgetRef) {
			if (!isHost()) return false;
			if (isVideoPermalinkPage()) {
				document.querySelectorAll('video').forEach((v) => watchElement(v));
				processVideoPage();
				const url = canonicalUrl();
				if (url) eagerPrefetch(url);
			} else {
				document.querySelectorAll('main video, [role="main"] video').forEach((video) => watchElement(video));
			}
			scanFeedCards(watchBudgetRef);
			return true;
		}

		function handleMutationNodes(nodes) {
			if (!isHost()) return false;
			if (isVideoPermalinkPage() && globalThis.__veloceMedia.hasAddedElement(nodes, playerPlaceholder + ', video')) processVideoPage();
			for (const node of nodes) {
				if (node.nodeType !== 1) continue;
				if (node.matches?.(FEED_CARD)) watchFeedCard(node);
				const card = node.closest?.(FEED_CARD);
				if (card && globalThis.__veloceMedia.hasAddedElement([node], 'video, a')) {
					watchFeedCard(card);
					if (isNearViewport(card, BADGE_MARGIN_PX)) processFeedCard(card);
				}
				if (!isVideoPermalinkPage()) {
					if (node.matches('video')) watchElement(node);
					for (const media of node.querySelectorAll('video')) watchElement(media);
				}
				if (node.querySelectorAll) {
					for (const card of node.querySelectorAll?.(FEED_CARD) || []) {
						watchFeedCard(card);
					}
				}
			}
			return true;
		}

		function getWatchBudget() {
			return isHost() ? 400 : null;
		}

		function getScanDebounceMs() {
			return isHost() ? 200 : null;
		}

		function onSpaNavigation() {
			resetCapture();
		}

		return {
			id: 'tiktok',
			feedCardSelector: FEED_CARD,
			isHost,
			isPlayerPlaceholder: (element) => element?.matches?.(playerPlaceholder) === true,
			isElementForeground(element) {
				if (element === document.documentElement) return isVideoPermalinkPage();
				return element.matches(playerPlaceholder) ? !!visiblePlayerRect(element) : null;
			},
			canonicalUrl,
			normalizeKey,
			findFeedCard,
			resolveDownloadUrl,
			findBadgeRoot,
			shouldBadgeElement,
			shouldStartPrefetch,
			processFeedCard,
			processMediaElement,
			watchFeedCard,
			scan,
			scheduleScrollScan,
			disconnect,
			handleMutationNodes,
			getWatchBudget,
			getScanDebounceMs,
			resetCapture,
			hookNavigation,
			onSpaNavigation,
			processWatchPage: processVideoPage
		};
	}

	window.__veloceRegisterSite('tiktok', createTiktokSite);
})();
