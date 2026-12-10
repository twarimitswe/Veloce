(function () {
	const storageKey = 'veloce_anikoto_batch';
	const alarmName = 'veloce-anikoto-batch';

	function watchUrl(value) {
		if (typeof value !== 'string') return null;
		const url = URL.parse(value);
		if (url?.protocol !== 'https:' || !/^(?:www\.)?anikototv\.bz$/.test(url.hostname) ||
			url.username || url.password || !/^\/watch\/[a-z0-9_-]+(?:\/ep-\d+(?:\.\d+)?)?\/?$/i.test(url.pathname)) return null;
		return url.origin + url.pathname.replace(/\/$/, '');
	}

	function seasonUrl(value) {
		return watchUrl(value)?.replace(/\/ep-\d+(?:\.\d+)?$/, '');
	}

	function safeFolder(name) {
		return String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '').slice(0, 100) || 'Anikoto';
	}

	async function readPage(catalog, allSeasons) {
		return new Promise((resolve) => {
			let selected = false;
			let catalogResult;
			let seasonTimeout;
			const finish = (result) => {
				observer.disconnect();
				clearTimeout(timeout);
				clearTimeout(seasonTimeout);
				resolve(result);
			};
			const inspect = () => {
				const title = document.querySelector('h1')?.textContent.trim() || '';
				if (catalog) {
					const episodes = [...document.querySelectorAll('#w-episodes a[href]')].map((link) => link.href);
					if (!episodes.some((href) => /\/ep-\d/.test(href))) return;
					const basePath = (href) => URL.parse(href, location.href)?.pathname.replace(/\/ep-[0-9.]+\/?$/, '').replace(/\/$/, '');
					const seriesCards = [...document.querySelectorAll('#watch-order .flexserieslist')];
					const seriesTitle = (name) => (name || '').trim().toLowerCase()
						.replace(/\s+(?:(?:\d+(?:st|nd|rd|th)\s+)?season\s*\d*|part\s+\d+)$/i, '').trim();
					const current = seriesCards.find((item) => {
						const href = item.querySelector('a[href]')?.href;
						return href && basePath(href) === basePath(location.href);
					});
					if (allSeasons && !selected) {
						selected = Boolean(current);
						current?.click();
					}
					const seasons = [...seriesCards, ...document.querySelectorAll('[data-relation]')]
						.filter((item) => /^(?:prequel|sequel)$/i.test(item.querySelector('.serieslabelitem')?.textContent.trim() ||
							item.getAttribute('data-relation') || '') ||
							(current && item !== current && title && seriesTitle(item.querySelector('img[alt]')?.alt) === seriesTitle(title)))
						.map((item) => (item.matches('a[href]') ? item : item.querySelector('a[href]'))?.href)
						.filter(Boolean);
					catalogResult = { title, episodes, seasons };
					if (allSeasons && !current && document.querySelector('#watch-order')) {
						seasonTimeout ||= setTimeout(() => finish(catalogResult), 3500);
						return;
					}
					finish(catalogResult);
					return;
				}
				const frame = document.querySelector('#player-wrapper #player iframe[src]');
				const video = document.querySelector('#player-wrapper #player video');
				const file = [...document.querySelectorAll('#downloadModalBody a[href]')]
					.map((link) => link.href).find((href) => /\.(?:mp4|webm|mkv)(?:[?#]|$)/i.test(href));
				if (frame || file || (video?.currentSrc && !video.mediaKeys && !video.srcObject && /^https:/i.test(video.currentSrc))) {
					finish({ frame: frame?.src, file: file || video?.currentSrc });
					return;
				}
				const servers = [...document.querySelectorAll('#w-servers li[data-link-id]')];
				const server = servers.find((item) => item.matches('.active') && item.getClientRects().length) ||
					servers.find((item) => item.getClientRects().length);
				if (!selected && server) {
					selected = true;
					server.click();
				}
			};
			const observer = new MutationObserver(inspect);
			const timeout = setTimeout(() => finish(catalogResult || null), 12_000);
			observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
			inspect();
		});
	}

	globalThis.__veloceCreateAnikotoBatch = ({ api, ensureConnected, getBaseDirectory, queueEpisode, readPlayer, notify }) => {
		let running = false;
		let tabId;
		let starting = false;

		async function navigate(url) {
			if (tabId == null) {
				const tab = await api.tabs.create({ url: 'about:blank', active: false });
				tabId = tab.id;
				await api.storage.session.set({ [storageKey]: tabId });
			}
			await new Promise((resolve, reject) => {
				const cleanup = () => {
					clearTimeout(timer);
					api.tabs.onUpdated.removeListener(updated);
					api.tabs.onRemoved.removeListener(removed);
				};
				const updated = (id, change, tab) => {
					if (id !== tabId || change.status !== 'complete') return;
					const matches = url === seasonUrl(url) ? seasonUrl(tab.url) === url : watchUrl(tab.url) === url;
					// A new tab can emit its initial about:blank completion after update().
					if (!matches) return;
					cleanup();
					resolve();
				};
				const removed = (id) => {
					if (id === tabId) {
						tabId = undefined;
						cleanup();
						reject(new Error('The episode tab was closed.'));
					}
				};
				const timer = setTimeout(() => {
					cleanup();
					reject(new Error('Anikoto did not finish loading.'));
				}, 20_000);
				api.tabs.onUpdated.addListener(updated);
				api.tabs.onRemoved.addListener(removed);
				void api.tabs.update(tabId, { url }).catch((error) => {
					cleanup();
					reject(error);
				});
			});
		}

		async function loadPage(url, catalog, allSeasons = false) {
			await navigate(url);
			const [result] = await api.scripting.executeScript({ target: { tabId }, func: readPage, args: [catalog, allSeasons] });
			return result?.result;
		}

		async function resolveEpisode(episode) {
			const info = await loadPage(episode.url, false);
			if (!info) return null;
			let sources = [];
			if (info.frame) {
				const media = await readPlayer(tabId, info.frame);
				if (!media?.encrypted) sources = (media?.sources || []).map((source) => ({ ...source, referer: info.frame }));
			}
			if (info.file) sources.push({ url: info.file, label: '', type: '', referer: episode.url });
			const choices = sources.flatMap((item) => {
				if (typeof item.url !== 'string') return [];
				const url = URL.parse(item.url);
				if (url?.protocol !== 'https:' || url.username || url.password) return [];
				const stream = /\.(?:m3u8|mpd)$/i.test(url.pathname);
				const ext = /\.(mp4|webm|mkv)$/i.exec(url.pathname)?.[0] ||
					(stream || item.type === 'mp4' || item.type === 'video/mp4' ? '.mp4' : '');
				const height = Number(/\b(\d{3,4})p\b/i.exec(item.label)?.[1]) || 0;
				return ext ? [{ url: url.href, stream, ext, height, referer: item.referer }] : [];
			});
			// Prefer the configured height, then the nearest lower known option.
			const limit = episode.quality;
			const score = ({ height }) => height === limit ? 10000 : height > 0 && height < limit ? 5000 + height : height === 0 ? 4000 : 3999 - height;
			const best = choices.sort((a, b) => score(b) - score(a))[0];
			if (!best) return null;
			const number = /\/ep-(\d+(?:\.\d+)?)$/.exec(episode.url)[1].padStart(2, '0');
			return {
				url: best.stream ? best.url : episode.url,
				directUrl: best.stream ? undefined : best.url,
				pageUrl: episode.url,
				referer: best.referer,
				fileName: `${episode.title} - Episode ${number}${best.ext}`,
				ext: best.ext,
				baseDirectory: episode.directory
			};
		}

		async function advance(batch) {
			if (batch.pendingSeasons.length) {
				const url = batch.pendingSeasons.shift();
				batch.seasons.push(url);
				const catalog = await loadPage(url, true, batch.allSeasons).catch(() => null);
				if (!catalog) {
					batch.missingSeasons++;
					return;
				}
				const title = safeFolder(catalog.title || url.split('/').at(-1));
				batch.title ||= title.replace(/\s+(?:(?:\d+(?:st|nd|rd|th)\s+)?season\s*\d*|part\s+\d+)$/i, '').trim() || title;
				const directory = [batch.base, 'playlists', batch.title, title].join('/');
				const episodes = [...new Set(catalog.episodes.map(watchUrl).filter((item) =>
					item && seasonUrl(item) === url && item !== url))];
				batch.episodes.push(...episodes.map((episode) => ({ url: episode, directory, title, quality: batch.quality })));
				if (batch.allSeasons) {
					for (const linked of (catalog.seasons || []).map(seasonUrl)) {
						if (!linked || batch.seasons.includes(linked) || batch.pendingSeasons.includes(linked)) continue;
						batch.pendingSeasons.push(linked);
					}
				}
				return;
			}
			const episode = batch.episodes[batch.index];
			const payload = await resolveEpisode(episode).catch(() => null);
			const result = payload ? await queueEpisode(payload) : 'unavailable';
			if (result === 'offline') return false;
			if (result === 'queued') batch.queued++;
			else if (result === 'existing') batch.existing++;
			else batch.unavailable.push(episode.url);
			batch.index++;
		}

		async function run() {
			if (running) return;
			running = true;
			try {
				const [{ [storageKey]: batch }, session] = await Promise.all([
					api.storage.local.get(storageKey), api.storage.session.get(storageKey)
				]);
				if (!batch || batch.finished) return;
				tabId = session[storageKey];
				if (tabId != null && !(await api.tabs.get(tabId).catch(() => null))) tabId = undefined;
				while (!batch.cancelled && (batch.pendingSeasons.length || batch.index < batch.episodes.length)) {
					if (!await ensureConnected()) return;
					if (await advance(batch) === false) return;
					const current = (await api.storage.local.get(storageKey))[storageKey];
					batch.cancelled = Boolean(current?.cancelled);
					await api.storage.local.set({ [storageKey]: batch });
				}
				const errors = batch.unavailable.length + batch.missingSeasons;
				notify(alarmName, batch.cancelled ? 'Anikoto batch stopped' : 'Anikoto episodes prepared',
					`${batch.queued} queued, ${batch.existing} already queued or downloaded, ${errors} unavailable.`);
				await api.alarms.clear(alarmName);
				await api.storage.session.remove(storageKey);
				if (tabId != null) await api.tabs.remove(tabId).catch(() => {});
				tabId = undefined;
				await api.storage.local.set({ [storageKey]: { ...batch, finished: true } });
			} finally {
				running = false;
			}
		}

		function wake() { void run().catch((error) => console.warn('[Veloce] Anikoto batch paused', error.message)); }
		api.alarms.onAlarm.addListener((alarm) => { if (alarm.name === alarmName) wake(); });

		return {
			wake,
			async start(tabUrl, allSeasons, quality) {
				const seed = seasonUrl(tabUrl);
				if (!seed || starting) return { error: 'Open an Anikoto episode to start.' };
				starting = true;
				try {
					const previous = (await api.storage.local.get(storageKey))[storageKey];
					if (previous && !previous.finished) return { error: 'An Anikoto batch is already being prepared.' };
					if (!await ensureConnected()) return { error: 'Connect Veloce before queuing episodes.' };
					const base = getBaseDirectory()?.replace(/[\\/]+$/, '');
					if (!base) return { error: 'Set a download folder in Veloce first.' };
					await api.storage.local.set({ [storageKey]: {
						base, quality, allSeasons, title: '', seasons: [], pendingSeasons: [seed],
						episodes: [], index: 0, queued: 0, existing: 0, unavailable: [], missingSeasons: 0
					} });
					await api.alarms.create(alarmName, { periodInMinutes: 1 });
					wake();
					return { ok: true };
				} finally {
					starting = false;
				}
			},
			async stop() {
				const batch = (await api.storage.local.get(storageKey))[storageKey];
				if (batch && !batch.finished) await api.storage.local.set({ [storageKey]: { ...batch, cancelled: true } });
				wake();
			}
		};
	};
})();
