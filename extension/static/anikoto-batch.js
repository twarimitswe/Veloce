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

	function episodeNumber(url) {
		return /\/ep-(\d+(?:\.\d+)?)$/.exec(url)?.[1];
	}

	function seasonTitle(name) {
		return name.replace(/\s+(?:(?:\d+(?:st|nd|rd|th)\s+)?season\s*\d*|part\s+\d+)$/i, '').trim();
	}

	function seasonNumber(title) {
		return Number(/\b(\d+)(?:st|nd|rd|th)\s+season\b|\b(?:season|part)\s+(\d+)\b/i.exec(title)?.slice(1).find(Boolean)) || 1;
	}

	function safeFolder(name) {
		const cleaned = String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
			.slice(0, 100).trimEnd().replace(/[. ]+$/, '') || 'Anikoto';
		return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned) ? '_' + cleaned.slice(0, 99) : cleaned;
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
						.map((item) => ({
							url: (item.matches('a[href]') ? item : item.querySelector('a[href]'))?.href,
							relation: (item.querySelector('.serieslabelitem')?.textContent.trim() ||
								item.getAttribute('data-relation') || '').toLowerCase()
						}))
						.filter((season) => season.url);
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

	globalThis.__veloceCreateAnikotoBatch = ({ api, ensureConnected, getBaseDirectory, prepareFolders, queueEpisode, readPlayer, notify }) => {
		let running = false;
		let tabId;
		let starting = false;
		const reviewKey = (id) => `${storageKey}-review-${id}`;

		async function navigate(targetId, url) {
			await new Promise((resolve, reject) => {
				const cleanup = () => {
					clearTimeout(timer);
					api.tabs.onUpdated.removeListener(updated);
					api.tabs.onRemoved.removeListener(removed);
				};
				const updated = (id, change, tab) => {
					if (id !== targetId || change.status !== 'complete') return;
					const matches = url === seasonUrl(url) ? seasonUrl(tab.url) === url : watchUrl(tab.url) === url;
					// A new tab can emit its initial about:blank completion after update().
					if (!matches) return;
					cleanup();
					resolve();
				};
				const removed = (id) => {
					if (id === targetId) {
						if (id === tabId) tabId = undefined;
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
				void api.tabs.update(targetId, { url }).catch((error) => {
					cleanup();
					reject(error);
				});
			});
		}

		async function readCatalog(targetId, allSeasons) {
			const [result] = await api.scripting.executeScript({
				target: { tabId: targetId }, func: readPage, args: [true, allSeasons]
			});
			return result?.result;
		}

		async function collectSeasons(seed, sourceTab, allSeasons) {
			const pending = [seed];
			const seen = new Set();
			const seasons = [];
			const predecessors = new Map();
			let workTab;
			let missingSeasons = 0;
			try {
				while (pending.length) {
					const url = pending.shift();
					seen.add(url);
					let catalog;
					try {
						if (!allSeasons && sourceTab != null) {
							catalog = await readCatalog(sourceTab, false);
						} else {
							if (workTab == null) workTab = (await api.tabs.create({ url: 'about:blank', active: false })).id;
							await navigate(workTab, url);
							catalog = await readCatalog(workTab, allSeasons);
						}
					} catch { /* Report a season whose catalog cannot be loaded. */ }
					const episodes = [...new Set((catalog?.episodes || []).map(watchUrl).filter((item) =>
						item && seasonUrl(item) === url && episodeNumber(item)))].sort((a, b) => Number(episodeNumber(a)) - Number(episodeNumber(b)));
					if (!episodes.length) missingSeasons++;
					else seasons.push({ url, title: safeFolder(catalog.title || url.split('/').at(-1)), episodes });
					if (!allSeasons) continue;
					for (const item of catalog?.seasons || []) {
						const linked = seasonUrl(item.url);
						if (!linked || linked === url) continue;
						if (item.relation === 'prequel' || item.relation === 'sequel') {
							const [before, after] = item.relation === 'prequel' ? [linked, url] : [url, linked];
							if (!predecessors.has(after)) predecessors.set(after, new Set());
							predecessors.get(after).add(before);
						}
						if (!seen.has(linked) && !pending.includes(linked)) pending.push(linked);
					}
				}
			} finally {
				if (workTab != null) await api.tabs.remove(workTab).catch(() => {});
			}
			// Follow explicit watch-order links before falling back to the titles' season numbers.
			const remaining = seasons.sort((a, b) => seasonNumber(a.title) - seasonNumber(b.title));
			const ordered = [];
			while (remaining.length) {
				const index = remaining.findIndex((season) => !remaining.some((other) => predecessors.get(season.url)?.has(other.url)));
				ordered.push(remaining.splice(Math.max(0, index), 1)[0]);
			}
			return { seasons: ordered, missingSeasons };
		}

		async function resolveEpisode(episode) {
			if (tabId == null) {
				tabId = (await api.tabs.create({ url: 'about:blank', active: false })).id;
				await api.storage.session.set({ [storageKey]: tabId });
			}
			await navigate(tabId, episode.url);
			const [result] = await api.scripting.executeScript({
				target: { tabId }, func: readPage, args: [false, false]
			});
			const info = result?.result;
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
			const number = episodeNumber(episode.url).padStart(2, '0');
			return {
				url: best.stream ? best.url : episode.url,
				directUrl: best.stream ? undefined : best.url,
				pageUrl: episode.url,
				referer: best.referer,
				fileName: `${episode.title} - Episode ${number}${best.ext}`,
				ext: best.ext,
				baseDirectory: episode.baseDirectory || episode.directory,
				seasonFolders: episode.seasonFolders
			};
		}

		async function advance(batch) {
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
				// Finish discovery for batches already approved in an older extension.
				if (!batch.cancelled && batch.pendingSeasons?.length) {
					for (const seed of batch.pendingSeasons) {
						const result = await collectSeasons(seed, null, batch.allSeasons);
						batch.missingSeasons += result.missingSeasons;
						for (const season of result.seasons) {
							batch.title ||= seasonTitle(season.title) || season.title;
							const directory = [batch.base, 'playlists', batch.title, season.title].join('/');
							for (const url of season.episodes) {
								if (!batch.episodes.some((item) => item.url === url)) {
									batch.episodes.push({ url, directory, quality: batch.quality, title: season.title });
								}
							}
						}
					}
					batch.pendingSeasons = [];
					const current = (await api.storage.local.get(storageKey))[storageKey];
					batch.cancelled = Boolean(current?.cancelled);
					await api.storage.local.set({ [storageKey]: batch });
				}
				while (!batch.cancelled && batch.index < batch.episodes.length) {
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
		api.tabs.onRemoved.addListener((id) => { void api.storage.session.remove(reviewKey(id)).catch(() => {}); });

		return {
			wake,
			async preview(tabId, tabUrl, allSeasons, quality) {
				const seed = seasonUrl(tabUrl);
				if (!seed) return { error: 'Open an Anikoto episode to start.' };
				if (!await ensureConnected()) return { error: 'Connect Veloce to review the destination.' };
				const base = getBaseDirectory()?.trim();
				if (!base) return { error: 'Set a download folder in Veloce first.' };
				const { seasons, missingSeasons } = await collectSeasons(seed, tabId, allSeasons);
				if (!seasons.length) return { error: 'Anikoto did not list any available episodes.' };
				const currentIndex = seasons.findIndex((season) => season.url === seed);
				const title = seasons[currentIndex]?.title || seasons[0].title;
				const series = safeFolder(seasonTitle(title) || title);
				const currentEpisode = episodeNumber(watchUrl(tabUrl));
				const plan = {
					id: crypto.randomUUID(), page: watchUrl(tabUrl), base, series, quality, currentEpisode, missingSeasons,
					seasons: seasons.map(({ url, title: season, episodes }, index) => ({
						title: season,
						episodes: episodes.map((url) => ({
							url, number: episodeNumber(url),
							earlier: Boolean(currentEpisode && currentIndex >= 0 &&
								(index < currentIndex || (index === currentIndex && Number(episodeNumber(url)) < Number(currentEpisode))))
						}))
					}))
				};
				await api.storage.session.set({ [reviewKey(tabId)]: plan });
				return plan;
			},
			async confirm(tabId, tabUrl, planId, startHere) {
				if (starting) return { error: 'An Anikoto batch is already being prepared.' };
				starting = true;
				try {
					const previous = (await api.storage.local.get(storageKey))[storageKey];
					if (previous && !previous.finished) return { error: 'An Anikoto batch is already being prepared.' };
					if (!await ensureConnected()) return { error: 'Connect Veloce before queuing episodes.' };
					const key = reviewKey(tabId);
					const plan = (await api.storage.session.get(key))[key];
					if (!plan || plan.id !== planId || plan.page !== watchUrl(tabUrl)) {
						return { error: 'Open the batch review again to continue.' };
					}
					const episodes = plan.seasons.flatMap(({ title, episodes }) => episodes
						.filter((entry) => !startHere || !entry.earlier)
						.map(({ url }) => ({
							url, title, quality: plan.quality, baseDirectory: plan.base,
							seasonFolders: { series: plan.series, season: title }
						})));
					if (!episodes.length) return { error: 'No episodes are available in this selection.' };
					const prepared = await prepareFolders({
						pageUrl: plan.page, baseDirectory: plan.base, series: plan.series,
						seasons: [...new Set(episodes.map((episode) => episode.title))]
					});
					if (prepared === 'offline') return { error: 'Could not reach Veloce to create the season folders.' };
					if (prepared?.error) return { error: prepared.error };
					await api.storage.local.set({ [storageKey]: {
						episodes, index: 0, queued: 0, existing: 0, unavailable: [], missingSeasons: 0
					} });
					await api.storage.session.remove(key);
					await api.alarms.create(alarmName, { periodInMinutes: 1 });
					wake();
					return { ok: true, count: episodes.length };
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
