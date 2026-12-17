(function () {
	const storageKey = 'veloce_anikoto_batch';
	const historyKey = storageKey + '-history';
	const alarmName = 'veloce-anikoto-batch';
	const maxAttempts = 10;
	const modeKey = (id) => storageKey + '-mode-' + id;
	const failureKey = (id) => storageKey + '-failure-' + id;

	function mitigation(error = '') {
		if (/disk|space|permission|write|save folder/i.test(error)) return 'Free disk space or choose a writable save folder, then retry.';
		if (/quality|resolution|verified/i.test(error)) return 'Open the episode and choose Automatic or a lower quality.';
		if (/browser|provider page|encrypted/i.test(error)) return 'Open the episode and use the provider’s download option if available.';
		if (/429|503|rate.limit|throttl/i.test(error)) return 'Wait for the provider to recover before retrying.';
		if (/connection|timed?\s*out|no new data|network/i.test(error)) return 'Check your connection and confirm the episode plays before retrying.';
		return 'Open the episode, check that it plays, then switch servers or retry with a fresh link.';
	}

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

	async function readCatalogPage(url, embedded, waitForSeasons) {
		const target = URL.parse(url);
		if (!target || target.origin !== location.origin) return null;
		const seasonPath = (href) => URL.parse(href, target)?.pathname.replace(/\/ep-[0-9.]+\/?$/, '').replace(/\/$/, '');
		const titleKey = (name = '') => name.toLowerCase().trim()
			.replace(/\s+(?:(?:\d+(?:st|nd|rd|th)\s+)?season\s*\d*|part\s+\d+)$/i, '').trim();
		const frame = embedded ? document.createElement('iframe') : null;
		if (frame) {
			frame.hidden = true;
			frame.style.setProperty('display', 'none', 'important');
			frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
			frame.src = target.href;
		}
		return new Promise((resolve) => {
			let observer;
			let seasonTimeout;
			let catalog;
			const finish = () => {
				observer?.disconnect();
				clearTimeout(timeout);
				clearTimeout(seasonTimeout);
				frame?.remove();
				resolve(catalog || null);
			};
			const inspectDocument = () => {
				const doc = frame ? frame.contentDocument : document;
				if (!doc || seasonPath(doc.URL) !== seasonPath(target)) return;
				observer?.disconnect();
				const inspect = () => {
					const episodes = [...doc.querySelectorAll('#w-episodes a[href]')]
						.map((link) => link.href)
						.filter((href) => /\/ep-\d+(?:\.\d+)?\/?$/.test(URL.parse(href)?.pathname || ''));
					if (!episodes.length) return;
					const title = doc.querySelector('h1')?.textContent.trim() || '';
					const cards = [...doc.querySelectorAll('#watch-order .flexserieslist, #ani-seasons a[href], [data-relation]')];
					const cardLink = (card) => (card.matches('a[href]') ? card : card.querySelector('a[href]'))?.href;
					const current = cards.find((card) => seasonPath(cardLink(card)) === seasonPath(target));
					let relations;
					try { relations = JSON.parse(current?.getAttribute('data-related') || '{}'); } catch { /* Older markup may omit the relation map. */ }
					const seasons = cards.flatMap((card) => {
						const href = cardLink(card);
						if (!href || seasonPath(href) === seasonPath(target)) return [];
						const relation = (card.getAttribute('data-relation') || relations?.[card.dataset.id] ||
							card.querySelector('.serieslabelitem')?.textContent || '').trim().toLowerCase();
						const name = card.querySelector('img[alt]')?.alt || card.querySelector('.name, .title')?.textContent || '';
						const sameSeries = title && name && titleKey(name) === titleKey(title);
						if (relation && !/^(prequel|sequel)$/.test(relation)) return [];
						return relation || sameSeries ? [{ url: href, relation }] : [];
					});
					catalog = { title, episodes, seasons };
					if (!waitForSeasons || seasons.length || !doc.querySelector('#watch-order, #ani-seasons')) return finish();
					seasonTimeout ||= setTimeout(finish, 4500);
				};
				observer = new MutationObserver(inspect);
				observer.observe(doc, { subtree: true, childList: true, characterData: true });
				inspect();
			};
			const timeout = setTimeout(finish, embedded ? 15_000 : waitForSeasons ? 5000 : 3500);
			if (frame) {
				frame.addEventListener('load', inspectDocument);
				document.body.appendChild(frame);
			} else {
				inspectDocument();
			}
		});
	}

	async function readEpisodePage(expectedUrl, attempted) {
		if (location.origin + location.pathname.replace(/\/$/, '') !== expectedUrl) return null;
		const playerFrame = '#player-wrapper #player iframe[src]';
		const previousFrames = attempted.length ? new Set([...document.querySelectorAll(playerFrame)].map((item) => item.src)) : null;
		return new Promise((resolve) => {
			let selected;
			let result;
			const finish = (value) => {
				observer.disconnect();
				clearTimeout(timeout);
				resolve(value);
			};
			const inspect = () => {
				const frame = [...document.querySelectorAll(playerFrame)].map((item) => URL.parse(item.src))
					.find((url) => url?.protocol === 'https:' && !previousFrames?.has(url.href));
				const video = document.querySelector('#player-wrapper #player video');
				const servers = [...document.querySelectorAll('#w-servers li[data-link-id]')]
					.filter((item) => item.getClientRects().length && !attempted.includes(item.dataset.linkId));
				const server = servers.find((item) => item.matches('.active')) || servers[0];
				const files = [];
				let browserLinks = false;
				const addFile = (href, label) => {
					const url = URL.parse(href, location.href);
					if (url?.protocol !== 'https:') return;
					if (!/\.(?:mp4|m4v|webm|mkv|mov|m3u8|mpd)$/i.test(url.pathname)) {
						browserLinks ||= Boolean(label);
						return;
					}
					files.push({ url: url.href, label });
				};
				for (const link of document.querySelectorAll('#downloadModalBody a[href], #w-servers a.mapper-dl-chip[href]:not(.mapper-dl-grp-toggle)')) {
					addFile(link.href, link.textContent.trim());
				}
				for (const control of document.querySelectorAll('#w-servers [download-data]')) {
					const data = control.getAttribute('download-data');
					if (!data || data.length > 64_000) continue;
					try {
						const entries = JSON.parse(atob(data));
						if (!Array.isArray(entries)) continue;
						for (const entry of entries.slice(0, 60)) {
							if (typeof entry?.url === 'string' && entry.url) {
								addFile(entry.url, typeof entry.name === 'string' ? entry.name.trim() : '');
							}
						}
					} catch { /* The normal Download dialog may still supply these links. */ }
				}
				if (video?.currentSrc && !video.mediaKeys && !video.srcObject) addFile(video.currentSrc, '');
				const supported = frame?.hostname === 'megaplay.buzz' && frame.pathname.startsWith('/stream/');
				result = { frame: supported ? frame.href : undefined, playerHost: frame?.hostname, files, browserLinks,
					server: selected || server?.dataset.linkId, alternatives: servers.some((item) => item.dataset.linkId !== (selected || server?.dataset.linkId)) };
				if (frame || (selected && files.length) || (!server && (files.length || browserLinks || attempted.length))) return finish(result);
				if (!selected && server) {
					selected = server.dataset.linkId;
					server.click();
				}
			};
			const observer = new MutationObserver(inspect);
			const timeout = setTimeout(() => finish(result || null), attempted.length ? 4500 : 12_000);
			observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-link-id'] });
			inspect();
		});
	}

	globalThis.__veloceCreateAnikotoBatch = ({ api, ensureConnected, historyReady = () => true, getBaseDirectory, prepareFolders, queueEpisode, readPlayer, notify, getDownloads, controlDownload, publishGroups, trace }) => {
		let running = false;
		let rerun = false;
		let tabId;
		let starting = false;
		let reviewing = false;
		let publishRevision = 0;
		const reviewKey = (id) => `${storageKey}-review-${id}`;

		async function ensureAlarm() {
			if (!await api.alarms.get(alarmName)) await api.alarms.create(alarmName, { periodInMinutes: 1 });
		}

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

		async function readCatalog(targetId, url, embedded = false, waitForSeasons = embedded) {
			try {
				const [result] = await api.scripting.executeScript({
					target: { tabId: targetId }, func: readCatalogPage, args: [url, embedded, waitForSeasons]
				});
				if (result?.result) return result.result;
				console.warn('[Veloce] Anikoto catalog returned no episodes:', new URL(url).pathname);
			} catch (error) {
				console.warn('[Veloce] Anikoto catalog could not be read:', new URL(url).pathname, error.name);
			}
			return null;
		}

		const catalogs = new Map();
		function catalogFor(sourceTab, page) {
			const stored = catalogs.get(sourceTab);
			if (stored?.page === page && stored.expires > Date.now()) return stored;
			const entry = { page, expires: Date.now() + 60_000 };
			entry.current = readCatalog(sourceTab, page).then((result) => {
				if (!result) entry.expires = 0;
				return result;
			});
			catalogs.set(sourceTab, entry);
			return entry;
		}

		function allCatalogs(sourceTab, page) {
			const entry = catalogFor(sourceTab, page);
			return entry.all ||= entry.current.then((current) => {
				if (!current) return { seasons: [], missingSeasons: 1 };
				const withRelations = current.seasons.length ? current : readCatalog(sourceTab, page, false, true);
				return collectSeasons(seasonUrl(page), sourceTab, true, withRelations);
			}).then((result) => {
				if (result.missingSeasons) entry.expires = Math.min(entry.expires, Date.now() + 5000);
				return result;
			});
		}

		async function collectSeasons(seed, sourceTab, allSeasons, current) {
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
					if (sourceTab != null) {
						catalog = url === seed ? await current : await readCatalog(sourceTab, url, true);
					}
					if (!catalog && (sourceTab == null || url !== seed)) {
						try {
							if (workTab == null) workTab = (await api.tabs.create({ url: 'about:blank', active: false })).id;
							await navigate(workTab, url);
							catalog = await readCatalog(workTab, url, false, allSeasons);
						} catch { /* Report a season whose catalog cannot be loaded. */ }
					}
					const episodes = [...new Set((catalog?.episodes || []).map(watchUrl).filter((item) =>
						item && seasonUrl(item) === url && episodeNumber(item)))].sort((a, b) => Number(episodeNumber(a)) - Number(episodeNumber(b)));
					if (!episodes.length) missingSeasons++;
					else seasons.push({ url, title: safeFolder(catalog.title || url.split('/').at(-1)), episodes });
					if (!allSeasons) continue;
					for (const item of catalog?.seasons || []) {
						const linked = seasonUrl(item.url);
						if (!linked || linked === url || new URL(linked).origin !== new URL(seed).origin) continue;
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
			// Related entries with a season number carry their order explicitly.
			const remaining = seasons.sort((a, b) => seasonNumber(a.title) - seasonNumber(b.title));
			const ordered = [];
			while (remaining.length) {
				const firstNumber = seasonNumber(remaining[0].title);
				const index = remaining.findIndex((season) => seasonNumber(season.title) === firstNumber &&
					!remaining.some((other) => seasonNumber(other.title) === firstNumber && predecessors.get(season.url)?.has(other.url)));
				ordered.push(remaining.splice(Math.max(0, index), 1)[0]);
			}
			return { seasons: ordered, missingSeasons };
		}

		async function resolveEpisode(episode, sourceTab, debug, fresh) {
			if (fresh) sourceTab = undefined;
			const source = sourceTab == null ? null : await api.tabs.get(sourceTab).catch(() => null);
			const currentEpisode = watchUrl(source?.url) === episode.url;
			if (!currentEpisode) {
				if (tabId == null) {
					tabId = (await api.tabs.create({ url: 'about:blank', active: false })).id;
					await api.storage.session.set({ [storageKey]: tabId });
				}
				sourceTab = tabId;
				if (fresh || watchUrl((await api.tabs.get(tabId)).url) !== episode.url) {
					await navigate(tabId, episode.url);
				}
			}
			const attempted = [];
			let failure = 'Anikoto did not expose a usable stream or file for this episode.';
			for (let i = 0; i < 5; i++) {
				const [result] = await api.scripting.executeScript({
					target: { tabId: sourceTab }, func: readEpisodePage, args: [episode.url, attempted]
				});
				const info = result?.result;
				if (!info) break;
				if (debug) trace('Batch episode page read', {
					currentEpisode, attempt: i + 1, playerHost: info.playerHost,
					directFiles: info.files?.length ?? 0, browserLinks: info.browserLinks
				});
				const selected = await selectEpisodeSource(episode, sourceTab, info, debug);
				if (selected.payload) return selected;
				failure = selected.error || failure;
				if (currentEpisode || !info.alternatives || !info.server || attempted.includes(info.server)) break;
				attempted.push(info.server);
			}
			return { error: failure };
		}

		async function selectEpisodeSource(episode, sourceTab, info, debug) {
			let sources = [];
			let media;
			if (info.frame) {
				media = await readPlayer(sourceTab, info.frame, debug, true);
				if (!media?.encrypted) sources = (media?.sources || []).map((source) => ({ ...source, referer: info.frame }));
			}
			sources.push(...(info.files || []).map((file) => ({ ...file, referer: episode.url })));
			const choices = sources.flatMap((item) => {
				if (typeof item.url !== 'string') return [];
				const url = URL.parse(item.url);
				if (url?.protocol !== 'https:' || url.username || url.password) return [];
				const stream = /\.(?:m3u8|mpd)$/i.test(url.pathname);
				const ext = /\.(mp4|m4v|webm|mkv|mov)$/i.exec(url.pathname)?.[0] ||
					(stream || item.type === 'mp4' || item.type === 'video/mp4' ? '.mp4' : '');
				const height = item.height || Number(/\b(\d{2,4})p\b/i.exec(item.label)?.[1] || (/^\d{2,4}$/.test(item.label) ? item.label : 0));
				return ext ? [{ url: url.href, stream, ext, height, referer: item.referer }] : [];
			});
			const limit = episode.quality;
			const best = choices
				.filter(({ height }) => !limit || (height > 0 && height <= limit))
				.sort((a, b) => b.height - a.height || Number(a.stream) - Number(b.stream))[0];
			if (debug) trace('Batch quality resolved', { requested: limit, selected: best?.height, choices: choices.length });
			if (!best) {
				if (choices.length && limit) return { error: `Anikoto did not expose a verified quality at or below ${limit}p. Try Automatic.` };
				if (media?.encrypted) return { error: 'The player reported encrypted media.' };
				if (info.browserLinks) return { error: 'Anikoto only exposed provider pages for this episode. Open the episode to use the browser.' };
				if (info.playerHost && !info.frame) return { error: `The ${info.playerHost} player did not expose a supported download source.` };
				if (info.frame) {
					if (media?.scriptError) return { error: 'Chrome could not inspect the MegaPlay frame.' };
					if (!media?.frameMatched) return { error: 'The MegaPlay frame did not finish loading the expected player.' };
					if (!media.playerReady) return { error: 'The MegaPlay page loaded, but its player did not initialize.' };
					return { error: 'MegaPlay initialized, but it exposed no playable stream or file.' };
				}
				return {};
			}
			const number = episodeNumber(episode.url).padStart(2, '0');
			return { payload: {
				url: best.stream ? best.url : episode.url,
				directUrl: best.stream ? undefined : best.url,
				pageUrl: episode.url,
				referer: best.referer,
				fileName: `${episode.title} - Episode ${number}${best.ext}`,
				ext: best.ext,
				baseDirectory: episode.baseDirectory || episode.directory,
				seasonFolders: episode.seasonFolders
			} };
		}

		async function advance(batch) {
			const episode = batch.episodes[batch.index];
			const jobs = getDownloads();
			const saved = jobs[episode.jobId];
			if (episode.outcome === 'existing' || (saved && ['completed', 'downloading', 'queued', 'paused'].includes(saved.status)) ||
				(batch.retryRound && (!needsEpisodeRetry(episode, jobs) || attempts(episode) >= maxAttempts))) {
				batch.index++;
				return;
			}
			if (batch.debug) trace('Resolving batch episode', { batch: batch.id, episode: episodeNumber(episode.url) });
			const { payload, error } = await resolveEpisode(episode, batch.sourceTab, batch.debug, batch.retryRound).catch((error) => {
				if (batch.debug) trace('Batch episode could not load', { episode: episodeNumber(episode.url), error: error.message });
				return { error: 'Veloce could not read this Anikoto episode page.' };
			});
			if (batch.id && await mode(batch.id) !== 'running') return false;
			const result = payload ? await queueEpisode(payload, batch.debug) : 'unavailable';
			if (batch.debug) trace('Batch episode queue reply', {
				batch: batch.id, id: result?.id, result: result?.id ? 'accepted' : result?.error ? 'rejected' : result
			});
			if (result === 'offline') return false;
			episode.attempts = attempts(episode) + 1;
			episode.error = error || result?.error;
			if (result?.id) {
				episode.jobId = result.id;
				episode.outcome = undefined;
				batch.queued++;
				const action = { paused: 'PAUSE_DOWNLOAD', stopped: 'CANCEL_DOWNLOAD' }[await mode(batch.id)];
				if (action && !['completed', 'error'].includes(getDownloads()[result.id]?.status)) {
					await controlDownload(action, result.id);
				}
			} else if (result === 'existing') {
				batch.existing++;
				episode.outcome = 'existing';
			} else {
				episode.outcome = 'unavailable';
				batch.unavailable.push(episode.url);
			}
			batch.index++;
		}

		async function run() {
			if (running || starting) return;
			running = true;
			try {
				const [{ current, history }, session] = await Promise.all([
					storedGroups(), api.storage.session.get(storageKey)
				]);
				if (current?.id && current.autoRetry === undefined && !current.hidden &&
					(!current.finished || current.episodes.some(({ jobId }) => ['queued', 'downloading'].includes(getDownloads()[jobId]?.status)))) {
					current.autoRetry = true;
					await api.storage.local.set({ [storageKey]: current });
					await api.alarms.create(alarmName, { periodInMinutes: 1 });
				}
				let batch = current && !current.finished ? current : undefined;
				if (!batch) {
					reviewing = true;
					try {
						batch = await selectRetryRound(current, history);
					} finally {
						reviewing = false;
					}
				}
				if (!batch) return;
				if (batch.autoRetry) await ensureAlarm();
				keepExistingEpisodeJobs(batch, history);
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
				while (!batch.cancelled && await mode(batch.id) === 'running' && batch.index < batch.episodes.length) {
					if (!await ensureConnected()) return;
					if (await advance(batch) === false) return;
					const current = (await api.storage.local.get(storageKey))[storageKey];
					batch.cancelled = Boolean(current?.cancelled);
					await api.storage.local.set({ [storageKey]: batch });
				}
				if (await mode(batch.id) === 'paused') {
					return;
				}
				const errors = batch.unavailable.length + batch.missingSeasons;
				if (!batch.id) notify(alarmName, batch.cancelled ? 'Anikoto batch stopped' : 'Anikoto episodes prepared',
					`${batch.queued} queued, ${batch.existing} already queued or downloaded, ${errors} unavailable.`);
				await api.storage.session.remove(storageKey);
				if (tabId != null) await api.tabs.remove(tabId).catch(() => {});
				tabId = undefined;
				await api.storage.local.set({ [storageKey]: { ...batch, finished: true } });
				if (batch.autoRetry) rerun = true;
				else await api.alarms.clear(alarmName);
			} finally {
				running = false;
				if (rerun) {
					rerun = false;
					wake();
				}
			}
		}

		function wake() {
			if (running) rerun = true;
			else void run().catch((error) => console.warn('[Veloce] Anikoto batch paused', error.message));
		}
		async function mode(id) {
			if (!id) return 'running';
			const key = modeKey(id);
			return (await api.storage.local.get(key))[key] || 'running';
		}

		async function storedGroups() {
			const stored = await api.storage.local.get([storageKey, historyKey]);
			return { current: stored[storageKey], history: stored[historyKey] || [] };
		}

		function batchKey(episodes) {
			return JSON.stringify(episodes.map(({ url, baseDirectory, directory }) => [url, baseDirectory ?? directory]));
		}

		function keepExistingEpisodeJobs(batch, history) {
			const jobs = getDownloads();
			const key = batchKey(batch.episodes);
			const ranks = { completed: 3, downloading: 2, queued: 2, paused: 1 };
			const rank = (id) => ranks[jobs[id]?.status] || 0;
			for (const previous of history) {
				if (!previous?.id || previous.id === batch.id || batchKey(previous.episodes) !== key) continue;
				for (const [index, episode] of batch.episodes.entries()) {
					const id = previous.episodes[index].jobId;
					if (rank(id) <= rank(episode.jobId)) continue;
					episode.jobId = id;
					episode.outcome = undefined;
					episode.error = undefined;
				}
			}
		}

		function needsEpisodeRetry(episode, jobs) {
			const status = jobs[episode.jobId]?.status;
			return status === 'error' || (!status && episode.outcome === 'unavailable');
		}

		function attempts(episode) {
			return episode.attempts ?? Number(Boolean(episode.jobId || episode.outcome));
		}

		async function selectRetryRound(current, history) {
			const batches = [current, ...history].filter((batch) => batch?.id && batch.autoRetry && !batch.settled && !batch.cancelled && !batch.hidden);
			if (!batches.length) {
				await api.alarms.clear(alarmName);
				return;
			}
			await ensureAlarm();
			if (!await historyReady() || !await ensureConnected()) return;
			const jobs = getDownloads();
			for (const batch of batches) {
				const state = await mode(batch.id);
				if (state === 'stopped') {
					batch.settled = true;
					await api.storage.local.set(batch === current ? { [storageKey]: batch } : { [historyKey]: history });
					continue;
				}
				if (state !== 'running') continue;
				if (batch.episodes.some(({ jobId }) => ['queued', 'downloading', 'paused'].includes(jobs[jobId]?.status))) continue;
				const failed = batch.episodes.filter((episode) => needsEpisodeRetry(episode, jobs));
				const failureKeys = failed.flatMap(({ jobId, outcome }) => jobId && outcome !== 'unavailable' ? [failureKey(jobId)] : []);
				const retained = failureKeys.length ? await api.storage.local.get(failureKeys) : {};
				for (const episode of failed) {
					if (episode.outcome !== 'unavailable') {
						episode.error = retained[failureKey(episode.jobId)] || jobs[episode.jobId]?.error || episode.error;
					}
				}
				const retryable = failed.filter((episode) => attempts(episode) < maxAttempts);
				if (retryable.length) {
					if (!batch.retryAt) {
						const highest = Math.max(...retryable.map(attempts));
						batch.retryAt = Date.now() + Math.min(60_000, 15_000 * 2 ** (highest - 1));
						await api.storage.local.set(batch === current ? { [storageKey]: batch } : { [historyKey]: history });
					} else if (Date.now() >= batch.retryAt && !starting) {
						batch.index = 0;
						batch.finished = false;
						batch.retryRound = true;
						batch.retryAt = undefined;
						batch.unavailable = [];
						const rest = history.filter(({ id }) => id !== batch.id);
						await api.storage.local.set({
							[storageKey]: batch,
							[historyKey]: batch !== current && current?.id ? [current, ...rest] : rest
						});
						return batch;
					}
					continue;
				}
				batch.settled = true;
				await api.storage.local.set(batch === current ? { [storageKey]: batch } : { [historyKey]: history });
				const missing = batch.episodes.filter((episode) => episode.outcome !== 'existing' && jobs[episode.jobId]?.status !== 'completed');
				if (missing.length) {
					const sample = missing[0];
					const reason = sample.error?.split('\n')[0].slice(0, 100) || 'No finished file was recorded.';
					notify?.(`${alarmName}-${batch.id}`, 'Anikoto episodes need attention',
						`${missing.length} episode${missing.length === 1 ? '' : 's'} still unavailable. Episode ${episodeNumber(sample.url)}: ${reason} ${mitigation(sample.error)}`);
				}
			}
			if (batches.every((batch) => batch.settled)) await api.alarms.clear(alarmName);
		}

		function identifyLegacy(batch) {
			if (!batch || batch.id || !batch.episodes?.length) return;
			batch.id = 'anikoto-legacy';
			batch.title = `${seasonTitle(batch.episodes[0].title) || batch.episodes[0].title} · Episodes`;
			batch.page = batch.episodes[0].url;
			const previousJobs = Object.values(getDownloads());
			for (const episode of batch.episodes) {
				const match = previousJobs.find((item) => watchUrl(item.sourceUrl) === episode.url &&
					/ - Episode \d+(?:\.\d+)?(?: \(\d+\))?\.\w+$/i.test(item.fileName));
				if (match) {
					episode.jobId = match.id;
					batch.queuedAt = Math.max(batch.queuedAt || 0, match.queuedAt || 0);
				} else if (batch.unavailable?.includes(episode.url)) {
					episode.outcome = 'unavailable';
				}
			}
		}

		function trackTitle(episode) {
			return `${episode.title} · Episode ${episodeNumber(episode.url)}`;
		}

		async function groups() {
			const { current, history } = await storedGroups();
			identifyLegacy(current);
			const batches = [current, ...history].filter((batch) => batch?.id);
			const modes = batches.length ? await api.storage.local.get(batches.map(({ id }) => modeKey(id))) : {};
			const matches = new Map();
			for (const batch of batches) {
				const key = batchKey(batch.episodes);
				if (!matches.has(key)) matches.set(key, []);
				matches.get(key).push(batch);
			}
			return batches.map((batch) => {
				const group = matches.get(batchKey(batch.episodes));
				const hidden = batch.hidden === true || group[0] !== batch;
				if (!hidden && group.length > 1) keepExistingEpisodeJobs(batch, group);
				return {
					id: batch.id, title: batch.title, sourceUrl: batch.page, queuedAt: batch.queuedAt, mode: modes[modeKey(batch.id)] || 'running',
					finished: batch.finished === true, hidden, settled: batch.settled === true,
					retryPending: Boolean(batch.retryAt || (batch.retryRound && !batch.finished)),
					episodes: batch.episodes.map((episode) => ({
						title: trackTitle(episode), sourceUrl: episode.url, jobId: episode.jobId, outcome: episode.outcome, error: episode.error,
						attempts: attempts(episode), advice: batch.settled ? mitigation(episode.error) : undefined
					}))
				};
			});
		}

		async function controlGroup(id, action, index, retryOptions) {
			const { current, history } = await storedGroups();
			identifyLegacy(current);
			const batch = current?.id === id ? current : history.find((group) => group.id === id);
			if (!batch) return false;
			keepExistingEpisodeJobs(batch, [current, ...history]);
			const jobs = getDownloads();
			const episode = batch.episodes[index];
			if (action === 'OPEN_FILE' || action === 'REVEAL_FILE') {
				const job = episode?.jobId || batch.episodes.find((item) => jobs[item.jobId]?.status === 'completed')?.jobId;
				return job ? controlDownload(action, job) : false;
			}
			if (action === 'REMOVE_DOWNLOAD') {
				if (!batch.finished) return false;
				batch.hidden = true;
				await api.storage.local.set(batch === current ? { [storageKey]: batch } : { [historyKey]: history });
				return true;
			}
			if (!['PAUSE_DOWNLOAD', 'RESUME_DOWNLOAD', 'CANCEL_DOWNLOAD'].includes(action)) return false;
			const nextMode = { PAUSE_DOWNLOAD: 'paused', RESUME_DOWNLOAD: 'running', CANCEL_DOWNLOAD: 'stopped' }[action];
			if (!await ensureConnected()) return false;
			if (action === 'RESUME_DOWNLOAD') {
				const unfinished = batch.episodes.some((item) => needsEpisodeRetry(item, jobs));
				if (unfinished) {
					if (batch !== current && current && !current.finished) return false;
					if (retryOptions) {
						batch.sourceTab = retryOptions.tabId;
						batch.debug = retryOptions.debug;
						for (const episode of batch.episodes) {
							if (needsEpisodeRetry(episode, jobs)) episode.quality = retryOptions.quality;
						}
					}
					batch.index = 0;
					batch.finished = false;
					batch.autoRetry = true;
					batch.settled = false;
					batch.retryAt = undefined;
					batch.retryRound = true;
					for (const episode of batch.episodes) {
						if (needsEpisodeRetry(episode, jobs)) episode.attempts = 0;
					}
					batch.unavailable = [];
					await api.storage.local.set({
						[storageKey]: batch,
						[historyKey]: [...history.filter((group) => group.id !== id), ...(batch !== current && current?.id ? [current] : [])]
					});
					await api.alarms.create(alarmName, { periodInMinutes: 1 });
				}
			}
			await api.storage.local.set({ [modeKey(id)]: nextMode });
			if (action === 'RESUME_DOWNLOAD' && !batch.finished) {
				await api.alarms.create(alarmName, { periodInMinutes: 1 });
			}
			const affected = batch.episodes.filter(({ jobId }) => {
				const status = jobs[jobId]?.status;
				return action === 'RESUME_DOWNLOAD' ? status === 'paused'
					: status === 'queued' || status === 'downloading' || (action === 'CANCEL_DOWNLOAD' && status === 'paused');
			});
			const results = await Promise.all(affected.map(({ jobId }) => controlDownload(action, jobId)));
			wake();
			return results.every(Boolean);
		}

		api.storage.onChanged.addListener((changes, area) => {
			if (area === 'local' && Object.keys(changes).some((key) => key.startsWith(storageKey))) {
				const revision = ++publishRevision;
				void groups().then((result) => {
					if (revision === publishRevision) publishGroups(result);
				}).catch(() => {});
			}
		});
		api.alarms.onAlarm.addListener((alarm) => { if (alarm.name === alarmName) wake(); });
		api.tabs.onRemoved.addListener((id) => {
			if (id === tabId) tabId = undefined;
			catalogs.delete(id);
			void api.storage.session.remove(reviewKey(id)).catch(() => {});
		});

		return {
			wake,
			groups,
			controlGroup,
			async downloadChanged(id, error) {
				if (!error) {
					void api.storage.local.remove(failureKey(id)).catch(() => {});
					wake();
					return;
				}
				const { current, history } = await storedGroups();
				const owner = [current, ...history].find((batch) =>
					batch?.autoRetry && !batch.settled && batch.episodes.some((episode) => episode.jobId === id));
				if (owner) {
					await api.storage.local.set({ [failureKey(id)]: error.replace(/https?:\/\/\S+/gi, '(source link)').slice(0, 300) });
					wake();
				}
				return Boolean(owner);
			},
			singleFolder(title, tabUrl) {
				const season = safeFolder(typeof title === 'string' && title.trim()
					? title : seasonUrl(tabUrl)?.split('/').at(-1));
				return { base: getBaseDirectory(), folders: { series: safeFolder(seasonTitle(season) || season), season, named: true } };
			},
			async openFolder(pageUrl, baseDirectory, series, season) {
				if (typeof baseDirectory !== 'string' || !baseDirectory.trim() || baseDirectory.includes('\0')) {
					return { error: 'Enter a save folder first.' };
				}
				if (!await ensureConnected()) return { error: 'Connect Veloce to open the folder.' };
				const result = await prepareFolders({
					pageUrl, baseDirectory: baseDirectory.trim(), series, seasons: [season], named: true, open: true
				});
				return result === 'offline' ? { error: 'Connect Veloce to open the folder.' } : result;
			},
			async seasonCount(tabId, tabUrl) {
				const page = watchUrl(tabUrl);
				if (!page) return { count: 0 };
				const { seasons } = await allCatalogs(tabId, page);
				return { count: seasons.length };
			},
			async preview(tabId, tabUrl, allSeasons, quality) {
				const page = watchUrl(tabUrl);
				const seed = seasonUrl(page);
				if (!seed) return { error: 'Open an Anikoto episode to start.' };
				if (!await ensureConnected()) return { error: 'Connect Veloce to review the destination.' };
				const base = getBaseDirectory()?.trim() || '';
				const [{ seasons, missingSeasons }, stored] = await Promise.all([
					allSeasons ? allCatalogs(tabId, page) : collectSeasons(seed, tabId, false, catalogFor(tabId, page).current),
					api.storage.local.get(storageKey)
				]);
				if (!seasons.length) return { error: 'Anikoto has not loaded the episode list. Go back and try again once it appears.' };
				if (allSeasons && seasons.length < 2) return { error: 'Only one season has a loaded episode list.' };
				const currentIndex = seasons.findIndex((season) => season.url === seed);
				const title = seasons[currentIndex]?.title || seasons[0].title;
				const series = safeFolder(seasonTitle(title) || title);
				const currentEpisode = episodeNumber(watchUrl(tabUrl));
				const plan = {
					id: crypto.randomUUID(), page, base, series, title, allSeasons, quality, currentEpisode, missingSeasons,
					activeBatch: Boolean(stored[storageKey] && !stored[storageKey].finished),
					seasons: seasons.map(({ title: season, episodes }, index) => ({
						title: season,
						folder: season,
						legacySeason: `Season ${String(seasonNumber(season) > 1 ? seasonNumber(season) : index + 1).padStart(2, '0')}`,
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
			async confirm(tabId, tabUrl, planId, startHere, requestedQuality, baseDirectory, debug) {
				if (starting || reviewing) return { error: 'An Anikoto batch is already being prepared.' };
				starting = true;
				try {
					const { current: previous, history } = await storedGroups();
					identifyLegacy(previous);
					if (!await ensureConnected()) return { error: 'Connect Veloce before queuing episodes.' };
					const key = reviewKey(tabId);
					const plan = (await api.storage.session.get(key))[key];
					if (!plan || plan.id !== planId || plan.page !== watchUrl(tabUrl)) {
						return { error: 'Open the batch review again to continue.' };
					}
					if (requestedQuality !== undefined && (!Number.isSafeInteger(requestedQuality) || requestedQuality < 0 || requestedQuality > 9999)) {
						return { error: 'Choose an available quality.' };
					}
					if (baseDirectory !== undefined && (typeof baseDirectory !== 'string' || !baseDirectory.trim() || baseDirectory.includes('\0'))) {
						return { error: 'Enter a valid save folder.' };
					}
					const base = baseDirectory?.trim() ?? plan.base;
					const quality = requestedQuality ?? plan.quality;
					const episodes = plan.seasons.flatMap(({ title, legacySeason, episodes }) => episodes
						.filter((entry) => !startHere || !entry.earlier)
						.map(({ url }) => ({
							url, title, quality, baseDirectory: base,
							seasonFolders: { series: plan.series, season: title, named: true, legacySeason }
						})));
					if (!episodes.length) return { error: 'No episodes are available in this selection.' };
					const selection = batchKey(episodes);
					if (previous && !previous.finished && batchKey(previous.episodes) !== selection) {
						return { error: 'An Anikoto batch is already being prepared.' };
					}
					const existing = [previous, ...history].find((batch) => batch?.id && !batch.hidden && batchKey(batch.episodes) === selection);
					if (existing && await mode(existing.id) !== 'stopped') {
						const jobs = getDownloads();
						const failed = existing.episodes.filter((episode) => needsEpisodeRetry(episode, jobs));
						const waitingForRetry = existing.autoRetry && !existing.settled &&
							failed.some((episode) => attempts(episode) < maxAttempts) && failed.every((episode) => episode.quality === quality);
						const retrying = existing.finished && !waitingForRetry && failed.length > 0;
						if (retrying && !await controlGroup(existing.id, 'RESUME_DOWNLOAD', undefined, { tabId, debug, quality })) {
							return { error: 'Could not retry the unavailable episodes.' };
						}
						return { ok: true, already: !retrying, retrying, count: episodes.length };
					}
					const prepared = await prepareFolders({
						pageUrl: plan.page, baseDirectory: base, series: plan.series, named: true,
						seasons: [...new Set(episodes.map((episode) => episode.seasonFolders.season))]
					});
					if (prepared === 'offline') return { error: 'Could not reach Veloce to create the season folders.' };
					if (prepared?.error) return { error: prepared.error };
					await api.storage.local.set({
						[storageKey]: {
							id: 'anikoto-' + plan.id, title: plan.allSeasons ? plan.series + ' · Seasons' : plan.title + ' · Episodes',
							page: plan.page, sourceTab: tabId, queuedAt: Date.now(), debug,
							episodes, index: 0, queued: 0, existing: 0, unavailable: [], missingSeasons: plan.missingSeasons, autoRetry: true
						},
						[historyKey]: previous?.id ? [previous, ...history] : history
					});
					await api.storage.session.remove(key);
					await api.alarms.create(alarmName, { periodInMinutes: 1 });
					wake();
					return { ok: true, count: episodes.length };
				} finally {
					starting = false;
					wake();
				}
			},
			async stop() {
				const batch = (await api.storage.local.get(storageKey))[storageKey];
				if (batch?.id) return controlGroup(batch.id, 'CANCEL_DOWNLOAD');
				if (batch && !batch.finished) await api.storage.local.set({ [storageKey]: { ...batch, cancelled: true } });
				wake();
			}
		};
	};
})();
