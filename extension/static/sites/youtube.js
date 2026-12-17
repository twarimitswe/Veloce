// YouTube — feed cards, watch/Shorts player, playlist menu, blob→watch URL resolution.
(function () {
	const FEED_CARD =
		'ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ' +
		'ytd-compact-video-renderer, ytd-playlist-video-renderer, yt-lockup-view-model, ' +
		'ytd-reel-item-renderer, ytd-reel-video-renderer';
	const playerPlaceholder = '#movie_player, #shorts-player, ytm-player, ytd-reel-video-renderer[is-active] #player';
	const playerChange = playerPlaceholder + ', video';

	function createYoutubeSite(ctx) {
		const {
			captureActive,
			placeBadge,
			removeBadge,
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
			closeMenu,
			showVeloceToast,
			resetScanStateDeep,
			cardIo,
			watchElement,
			isSocialFeedPage,
			visibleMediaRect,
			visiblePlayerRect,
			clipRectToViewport,
			mediaVisibleRect,
			isDedicatedMediaPage: coreIsDedicatedMediaPage,
			findMediaOverlay,
			cardViewportScore,
			eagerPrefetch,
			setPrefetchFocus,
			setReelsPrefetchFocus
		} = ctx;

		const focusPrefetch = setPrefetchFocus || setReelsPrefetchFocus;

		let scrollScanTimer = null;
		let lastWatchVideoId = null;
		let lastWatchUrl = '';
		let playerFormatsRequest;
		let warmedPlayer;
		let playerFormats;
		const titleRequests = new Map();

		function lookupDownloadTitle(url) {
			const key = canonicalUrl(url);
			if (!key) return Promise.resolve(null);
			const pending = titleRequests.get(key);
			if (pending) return pending;
			const lookup = new Promise((resolve) => {
				ctx.sendMessage({ type: 'VELOCE_YOUTUBE_TITLE', url: key }, (reply) => resolve(reply?.title || null));
			});
			if (titleRequests.size >= 100) titleRequests.delete(titleRequests.keys().next().value);
			titleRequests.set(key, lookup);
			void lookup.then((title) => {
				if (!title && titleRequests.get(key) === lookup) titleRequests.delete(key);
			});
			return lookup;
		}

		function readPlayerFormats(url) {
			if (!url || url !== canonicalUrl()) return Promise.resolve([]);
			if (playerFormats?.url === url && playerFormats.until > Date.now()) return Promise.resolve(playerFormats.rows);
			if (playerFormatsRequest?.url === url) return playerFormatsRequest.result;
			const request = { url, result: null };
			request.result = new Promise((resolve) => {
				ctx.sendMessage({ type: 'VELOCE_YOUTUBE_PLAYER_FORMATS', url }, (formats) => {
					const rows = url === canonicalUrl() && Array.isArray(formats) ? formats : [];
					if (rows.length) playerFormats = { url, rows, until: Date.now() + 30_000 };
					resolve(rows);
				});
			}).finally(() => {
				if (playerFormatsRequest === request) playerFormatsRequest = null;
			});
			playerFormatsRequest = request;
			return request.result;
		}

		function isHost() {
			return /youtube\.com|youtu\.be/i.test(location.hostname);
		}

		function isWatchPage() {
			if (!/youtube\.com/i.test(location.hostname)) return false;
			if (/^\/shorts\/[^/?#]+/.test(location.pathname)) return true;
			return location.pathname === '/watch' && !!new URL(location.href).searchParams.get('v');
		}

		function canonicalUrl(href = location.href) {
			try {
				const u = new URL(href, location.origin);
				const host = u.hostname.toLowerCase();
				if (host === 'youtu.be') {
					const id = u.pathname.split('/').filter(Boolean)[0];
					if (id) return `https://www.youtube.com/watch?v=${id}`;
				}
				if (host.includes('youtube.com')) {
					if (u.pathname.startsWith('/shorts/')) {
						const id = u.pathname.split('/').filter(Boolean)[1];
						if (id) return `https://www.youtube.com/shorts/${id}`;
					}
					if (u.pathname === '/watch') {
						const v = u.searchParams.get('v');
						if (v) return `https://www.youtube.com/watch?v=${v}`;
					}
				}
			} catch { /* ignore */ }
			return null;
		}

		function normalizeKey(url) {
			try {
				const u = new URL(url);
				if (u.hostname.toLowerCase() === 'youtu.be') {
					const id = u.pathname.split('/').filter(Boolean)[0];
					if (id) return `https://www.youtube.com/watch?v=${id}`;
				}
				if (u.hostname.toLowerCase().includes('youtube.com')) {
					return canonicalUrl(u.href);
				}
			} catch { /* ignore */ }
			return null;
		}

		function findFeedCard(el) {
			for (let node = el; node?.closest; node = node.getRootNode().host) {
				const card = node.closest(FEED_CARD);
				if (!card) continue;
				return location.pathname.startsWith('/shorts/') && card.matches('ytd-reel-video-renderer') ? null : card;
			}
			return null;
		}

		function currentWatchVideoId(href = location.href) {
			try {
				const u = new URL(href, location.origin);
				if (u.pathname.startsWith('/shorts/')) {
					return u.pathname.split('/').filter(Boolean)[1] || null;
				}
				if (u.pathname === '/watch') return u.searchParams.get('v');
			} catch { /* ignore */ }
			return null;
		}

		function findMainPlayerVideo() {
			for (const sel of [
				...(location.pathname.startsWith('/shorts/') ? ['#shorts-player video', 'ytd-reel-video-renderer[is-active] video'] : []),
				'#movie_player video.html5-main-video',
				'#movie_player video',
				'ytd-watch-flexy #player video',
				'#player video.html5-main-video',
				'ytd-shorts video',
				'video.html5-main-video'
			]) {
				const v = document.querySelector(sel);
				if (v && isMainPlayerEl(v) && visiblePlayerRect(v)) return v;
			}
			return null;
		}
		function isMainPlayerEl(el) {
			return !!el?.closest?.(
				'#movie_player, #shorts-player, #player-container, #player, ytd-watch-flexy #player, ' +
				'.html5-video-player, ytd-shorts[disable-persistence], ytd-shorts #shorts-container, ' +
				'ytd-reel-video-renderer'
			);
		}

		function isHoverPreview(el) {
			if (!el || el.tagName !== 'VIDEO') return false;
			if (el.closest('ytd-video-preview, ytd-miniplayer, #preview, .video-preview')) return true;
			if (!isHost()) return false;
			if (isMainPlayerEl(el)) return false;
			if (findFeedCard(el)) return false;
			return true;
		}


		function findWatchLinkInCard(card) {
			if (!card) return null;
			let best = null;
			let bestScore = -1;
			const scoreLink = (a, url) => {
				let s = 0;
				const id = a.id || '';
				if (id === 'thumbnail-link' || id === 'thumbnail') s += 100;
				if (a.classList?.contains('ytLockupViewModelContentImage')) s += 100;
				if (a.closest?.('ytd-thumbnail')) s += 50;
				if (a.classList?.contains('ytd-reel-item-thumbnail')) s += 40;
				if (url.includes('/shorts/')) s += 10;
				if (a.classList?.contains('yt-simple-endpoint')) s += 5;
				return s;
			};
			for (const node of globalThis.__veloceMedia.queryOpenRoots(card, 'a[href]')) {
				const href = node.getAttribute('href') || node.href;
				if (!href || href.startsWith('#')) continue;
				const url = canonicalUrl(href);
				if (!url) continue;
				const s = scoreLink(node, url);
				if (s > bestScore) {
					bestScore = s;
					best = { anchor: node, url };
				}
			}
			return best;
		}

		function findLayoutElInCard(card) {
			if (!card) return null;
			const [thumb] = globalThis.__veloceMedia.queryOpenRoots(card, 'ytd-thumbnail, #thumbnail, #thumbnail-link, a.ytLockupViewModelContentImage');
			return thumb || card.querySelector?.('#content') || card;
		}

		function isCardReady(card) {
			if (!card) return false;
			if (findWatchLinkInCard(card)) return true;
			const [content] = globalThis.__veloceMedia.queryOpenRoots(card, '#content');
			return Boolean(content?.textContent.trim());
		}

		function findWatchUrl(el) {
			if (!el) return null;
			const card = findFeedCard(el);
			if (card) {
				const hit = findWatchLinkInCard(card);
				if (hit) return hit.url;
			}
			if (isMainPlayerEl(el)) return canonicalUrl();
			if (/^\/shorts\/[^/?#]+/.test(location.pathname)) return canonicalUrl();
			let node = el;
			for (let i = 0; i < 10 && node; i++) {
				if (node.matches?.('a[href*="/watch"], a[href*="/shorts/"], a[href*="youtu.be/"]')) {
					return canonicalUrl(node.getAttribute('href') || node.href);
				}
				node = node.parentElement;
			}
			return null;
		}

		function resolveDownloadUrl(raw, anchor) {
			if (!isHost() || !anchor) return null;
			if (ctx.isBrowserOnlyUrl(raw)) {
				return findWatchUrl(anchor);
			}
			if (/googlevideo\.com/i.test(raw)) {
				return findWatchUrl(anchor) || (isMainPlayerEl(anchor) ? canonicalUrl() : null);
			}
			return null;
		}

		function findBadgeRoot(anchor) {
			if (location.pathname.startsWith('/shorts/')) {
				const reel = anchor.closest('#reel-overlay-container') || anchor.closest('ytd-reel-video-renderer');
				if (reel) return reel;
			}
			const card = findFeedCard(anchor);
			if (card) return card.closest('ytd-rich-item-renderer') ||
				card.getRootNode().host?.closest('ytd-rich-item-renderer') || card;
			const player = anchor.closest('#movie_player, #shorts-player, ytd-player, .html5-video-player, ytd-shorts');
			if (player) return player;
			return anchor;
		}

		function downloadTitle(url, anchor, rows) {
			const target = canonicalUrl(url);
			if (!target) return null;
			const card = findFeedCard(anchor);
			const cardTitle = card && [...globalThis.__veloceMedia.queryOpenRoots(card,
				'a#video-title, a#video-title-link, a.ytLockupMetadataViewModelTitle, h3 a[href]')]
				.find((link) => canonicalUrl(link.href) === target);
			const coordinatorTitle = rows?.find((row) => row.label?.includes(' — '))?.label.split(' — ').slice(0, -1).join(' — ');
			const playerTitle = rows?.find((row) => row.title)?.title;
			const current = target === canonicalUrl();
			const candidates = [playerTitle, cardTitle?.getAttribute('title') || cardTitle?.textContent,
				coordinatorTitle, current && document.querySelector('meta[property="og:title"]')?.content,
				current && document.title.replace(/\s+-\s+YouTube\s*$/i, '')];
			return candidates.map((title) => typeof title === 'string' ? title.trim() : '')
				.find((title) => title && !/^(?:youtube|video|watch|shorts|media download)(?:[_ -]\d{2,4}p)?$/i.test(title)) || null;
		}

		function prefetchInteraction(event) {
			if (!captureActive()) return;
			const link = event.composedPath().find((node) => node.matches?.('a[href]') && canonicalUrl(node.href));
			const target = link ? canonicalUrl(link.href) : isMainPlayerEl(event.target) && canonicalUrl();
			if (target) eagerPrefetch(target);
		}

		function shouldBadgeElement(el) {
			if (!isHost()) return true;
			if (el.tagName === 'VIDEO' && isHoverPreview(el)) return false;
			if (!isWatchPage()) return true;
			return isMainPlayerEl(el) || !!findFeedCard(el);
		}

		function isElementForeground(el) {
			if (!isHost()) return null;
			if (el === document.documentElement) return isWatchPage();
			if (el.matches(playerPlaceholder)) return Boolean(visiblePlayerRect(el));
			if (findFeedCard(el)) {
				const card = findFeedCard(el);
				const layoutEl = findLayoutElInCard(card) || el;
				const cardVis = mediaVisibleRect(layoutEl) || clipRectToViewport(card.getBoundingClientRect());
				return isNearViewport(card, BADGE_MARGIN_PX) && cardVis && cardVis.width >= 48 && cardVis.height >= 36;
			}
			if (coreIsDedicatedMediaPage() && !findMediaOverlay()) {
				if (isWatchPage() && findFeedCard(el) && !isMainPlayerEl(el)) {
					if (!isNearViewport(el, 0)) return false;
					const vis = visibleMediaRect(el);
					return !!(vis && vis.width >= 64 && vis.height >= 64);
				}
				return true;
			}
			return null;
		}

		function shouldWatchLink(a) {
			if (!isHost()) return null;
			const href = a.href;
			if (canonicalUrl(href)) return !!findFeedCard(a);
			return null;
		}

		function shouldStartPrefetch(resolvedUrl, anchor) {
			if (!isHost()) return null;
			// Watch page: only prefetch the main player — sidebar cards flood yt-dlp.
			if (isWatchPage() && anchor && findFeedCard(anchor) && !isMainPlayerEl(anchor)) {
				return false;
			}
			return true;
		}

		function isPlaylistContext(href = location.href) {
			try {
				const u = new URL(href);
				if (u.pathname === '/playlist' && u.searchParams.get('list')) return true;
				return u.pathname === '/watch' && !!u.searchParams.get('list');
			} catch { return false; }
		}

		function playlistTargetUrl(href = location.href) {
			try {
				const u = new URL(href);
				const list = u.searchParams.get('list');
				if (!list) return null;
				if (u.pathname === '/playlist') {
					u.hash = '';
					return u.href;
				}
				const v = u.searchParams.get('v');
				if (u.pathname === '/watch' && v) {
					return `https://www.youtube.com/watch?v=${v}&list=${list}`;
				}
				return `https://www.youtube.com/playlist?list=${list}`;
			} catch { return null; }
		}

		function queuePlaylistDownload(playlistUrl, pageUrl) {
			closeMenu();
			chrome.storage.local.get(['veloce_base_dir'], (cfg) => {
				const payload = {
					url: playlistUrl,
					pageUrl,
					referer: pageUrl,
					fileName: 'playlist',
					baseDirectory: cfg.veloce_base_dir || undefined,
					threads: 8,
					playlist: true
				};
				chrome.runtime.sendMessage({ type: 'VELOCE_NEW_DOWNLOAD', payload }, (resp) => {
					if (chrome.runtime.lastError || !resp?.ok) {
						showVeloceToast('Veloce: could not start playlist — is the backend running?', true);
						return;
					}
					showVeloceToast('Veloce: playlist request sent', false);
				});
			});
		}

		function appendPlaylistDownloadOption(menu, closeBtn, pageUrl) {
			if (!/youtube\.com/i.test(location.hostname)) return;
			if (!isPlaylistContext(pageUrl)) return;
			const playlistUrl = playlistTargetUrl(pageUrl);
			if (!playlistUrl) return;
			const btn = document.createElement('button');
			btn.className = 'menu-item menu-item-playlist';
			btn.textContent = 'Download entire playlist (uses Settings)';
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				closeMenu();
				queuePlaylistDownload(playlistUrl, pageUrl);
			});
			menu.insertBefore(btn, closeBtn);
		}

		function processWatchPage() {
			if (!captureActive() || !isWatchPage()) return null;

			const url = canonicalUrl();
			const video = findMainPlayerVideo();
			const anchor = (video && !isHoverPreview(video) && visiblePlayerRect(video) ? video : null) ||
				[...document.querySelectorAll(playerPlaceholder)].find((player) =>
					!player.closest('ytd-video-preview, ytd-miniplayer') && visiblePlayerRect(player)) || document.documentElement;
			if (!url || !anchor) return null;
			eagerPrefetch(url);

			const urlKey = normalizeBadgeKey(url);
			const warmKey = urlKey + (video ? ':player' : ':page');
			if (warmedPlayer !== warmKey) {
				warmedPlayer = warmKey;
				void readPlayerFormats(url);
			}
			if (!shouldAttemptBadge?.(urlKey, anchor)) return null;

			const placed = placeBadge(url, anchor, url, true);
			if (!placed) return null;
			anchor.setAttribute(SCANNED_ATTR, '1');
			return url;
		}

		function onWatchVideoChanged() {
			const vid = currentWatchVideoId();
			if (!vid) return;
			if (vid === lastWatchVideoId) return;

			const prevUrl = lastWatchUrl || '';
			const url = canonicalUrl();
			const isRealChange = lastWatchVideoId != null;

			lastWatchVideoId = vid;
			lastWatchUrl = url || '';

			if (isRealChange) {
				closeMenu();
				for (const key of [...badgeKeys]) removeBadge(key);
				dismissedBadges?.clear?.();
				resetScanStateDeep(document.documentElement);
			}

			if (url) {
				if (isRealChange) focusPrefetch?.(url, prevUrl || null);
				processWatchPage();
			}
			ctx.invokeScan?.();
		}

		function processFeedCard(card) {
			if (!captureActive() || !card) return null;
			if (!isCardReady(card)) return null;

			const hit = findWatchLinkInCard(card);
			if (!hit) return null;

			const { anchor, url } = hit;
			const urlKey = normalizeBadgeKey(url);
			if (!shouldAttemptBadge?.(urlKey, anchor)) return null;
			if (anchor.getAttribute(SCANNED_ATTR)) {
				if (!badges.has(urlKey)) anchor.removeAttribute(SCANNED_ATTR);
				else return url;
			}

			if (!shouldBadgeElement(anchor)) return null;

			if (!findFeedCard(anchor) && card.matches('ytd-reel-video-renderer')) return null;
			const placed = placeBadge(url, anchor, url);
			if (!placed) return null;

			anchor.setAttribute(SCANNED_ATTR, '1');
			return url;
		}

		function processMediaElement(el) {
			if (isWatchPage() && isMainPlayerEl(el) && !isHoverPreview(el)) return processWatchPage();
			const card = findFeedCard(el);
			if (card) return processFeedCard(card);
			return null;
		}

		function queryFeedCards() {
			return [...globalThis.__veloceMedia.queryOpenRoots(document.documentElement, FEED_CARD)];
		}

		function watchFeedCard(card) {
			if (!captureActive() || !card || card.getAttribute(CARD_WATCH_ATTR)) return;
			card.setAttribute(CARD_WATCH_ATTR, '1');
			cardIo.observe(card);
		}

		function scanFeedCardsVisible(cards) {
			if (!captureActive() || !isHost()) return;
			const visible = (cards || queryFeedCards())
				.filter((card) => isNearViewport(card, BADGE_MARGIN_PX))
				.sort((a, b) => cardViewportScore(a) - cardViewportScore(b));
			for (const card of visible) {
				watchFeedCard(card);
				processFeedCard(card);
			}
		}

		function scanFeedCards(watchBudgetRef, cards) {
			for (const card of cards || queryFeedCards()) {
				watchFeedCard(card);
				if (watchBudgetRef.value <= 0) continue;
				if (isNearViewport(card, BADGE_MARGIN_PX)) {
					watchBudgetRef.value--;
					processFeedCard(card);
				}
			}
		}

		function scheduleScrollScan() {
			if (!isHost()) return;
			clearTimeout(scrollScanTimer);
			// Same debounce window as the mutation-driven scan path (getScanDebounceMs),
			// so scroll- and mutation-triggered rescans no longer race on two different timings.
			scrollScanTimer = setTimeout(scanFeedCardsVisible, getScanDebounceMs());
		}

		function resetCapture() {
			closeMenu();
			lastWatchVideoId = null;
			lastWatchUrl = '';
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
				lastKey = key;
				if (isWatchPage()) {
					onWatchVideoChanged();
				} else {
					resetCapture();
					if (captureActive()) ctx.invokeScan?.();
				}
			};

			const cleanup = globalThis.__veloceMedia.watchNavigation(onRoute);
			document.addEventListener('pointerdown', prefetchInteraction, true);
			document.addEventListener('focusin', prefetchInteraction, true);
			document.addEventListener('playing', prefetchInteraction, true);
			return () => {
				cleanup?.();
				document.removeEventListener('pointerdown', prefetchInteraction, true);
				document.removeEventListener('focusin', prefetchInteraction, true);
				document.removeEventListener('playing', prefetchInteraction, true);
			};
		}

		function scan(watchBudgetRef) {
			if (!isHost()) return false;
			for (const sel of [
				'#movie_player video',
				'ytd-watch-flexy #player video',
				'#player video',
				'ytd-shorts video',
				'ytd-reel-video-renderer video',
				'video.html5-main-video'
			]) {
				document.querySelectorAll(sel).forEach((player) => watchElement(player));
			}
			if (isWatchPage()) {
				processWatchPage();
				const watchUrl = canonicalUrl();
				lastWatchVideoId ??= currentWatchVideoId();
				lastWatchUrl ||= watchUrl || '';
				if (watchUrl) {
					focusPrefetch?.(watchUrl, null);
					eagerPrefetch(watchUrl);
				}
			}
			// Single tree walk shared by both passes instead of each querying independently.
			const cards = queryFeedCards();
			scanFeedCards(watchBudgetRef, cards);
			scanFeedCardsVisible(cards);
			return true;
		}

		function scanSubtree() {
			if (!isHost()) return false;
			scanFeedCardsVisible();
			return true;
		}

		function handleMutationNodes(nodes) {
			if (!isHost()) return false;
			if (isWatchPage() && globalThis.__veloceMedia.hasAddedElement(nodes, playerChange)) processWatchPage();
			for (const node of nodes) {
				if (node.nodeType !== 1) continue;
				if (node.matches?.(FEED_CARD)) watchFeedCard(node);
				if (node.querySelectorAll) {
					for (const card of node.querySelectorAll?.(FEED_CARD) || []) {
						watchFeedCard(card);
					}
				}
			}
			scanFeedCardsVisible();
			return true;
		}

		function getWatchBudget() {
			return isHost() ? 600 : null;
		}

		function getScanDebounceMs() {
			return isHost() ? 200 : null;
		}

		function onSpaNavigation() {
			if (isWatchPage()) onWatchVideoChanged();
			else resetCapture();
		}

		return {
			id: 'youtube',
			feedCardSelector: FEED_CARD,
			isHost,
			isWatchPage,
			readPlayerFormats,
			downloadTitle,
			lookupDownloadTitle,
			isPlayerPlaceholder: (element) => element?.matches?.(playerPlaceholder) === true,
			canonicalUrl,
			normalizeKey,
			findFeedCard,
			findLayoutElInCard,
			findWatchUrl,
			resolveDownloadUrl,
			findBadgeRoot,
			shouldBadgeElement,
			isElementForeground,
			shouldWatchLink,
			shouldStartPrefetch,
			appendPlaylistDownloadOption,
			processFeedCard,
			processMediaElement,
			watchFeedCard,
			scan,
			scanSubtree,
			handleMutationNodes,
			getWatchBudget,
			getScanDebounceMs,
			scheduleScrollScan,
			resetCapture,
			hookNavigation,
			onSpaNavigation,
			onWatchVideoChanged,
			processWatchPage
		};
	}

	window.__veloceRegisterSite('youtube', createYoutubeSite);
})();
