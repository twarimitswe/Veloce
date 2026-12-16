(function () {
	const playerSelector = '#player-wrapper #player iframe[src], #player-wrapper #player video';
	const placeholderSelector = '#player-wrapper #player';
	const serverSelector = '#w-servers li[data-link-id]';
	const catalogSelector = '.ani.poster > a[href*="/watch/"]';
	const downloadSelector = '#downloadModalBody a[href], #w-servers a.mapper-dl-chip[href]:not(.mapper-dl-grp-toggle)';
	const downloadControlSelector = '#w-servers [download-data]';
	const episodePath = /^\/watch\/[a-z0-9_-]+(?:\/ep-[0-9.]+)?\/?$/i;
	const fileType = /\.(mp4|m4v|webm|mkv|mov|srt|vtt|ass|zip)$/i;
	const manifestType = /\.(?:m3u8|mpd)$/i;

	window.__veloceRegisterSite?.('anikoto', (ctx) => {
		const { captureActive, clipRectToViewport, visiblePlayerRect, placeBadge, removeBadge,
			shouldAttemptBadge, openBatchDialog, showVeloceToast, sendMessage } = ctx;
		const isHost = () => /^(?:www\.)?anikototv\.bz$/i.test(location.hostname);
		let playerBadge;
		let lastFrame;
		let playerRequest;

		const send = (type, details = {}) => new Promise((resolve) => sendMessage({ type, ...details }, resolve));
		const heightOf = (label) => Number(/\b(\d{2,4})p\b/i.exec(label)?.[1] || (/^\d{2,4}$/.test(label) ? label : 0));
		const debug = () => localStorage.getItem('veloceAnikotoDebug') === 'true';
		function trace(step, detail) {
			if (debug()) console.info('[Veloce Anikoto]', new Date().toISOString(), step, detail);
		}

		function reviewState(heading, back, message) {
			const dialog = openBatchDialog(heading, back);
			const status = document.createElement('div');
			status.className = 'menu-status';
			status.setAttribute('role', 'status');
			status.textContent = message;
			dialog.menu.insertBefore(status, dialog.footer);
			return { ...dialog, status };
		}

		function field(dialog, label, control) {
			const wrapper = document.createElement('label');
			wrapper.className = 'batch-review-field';
			wrapper.append(label, control);
			dialog.menu.insertBefore(wrapper, dialog.footer);
			return wrapper;
		}

		function button(dialog, label, action) {
			const element = document.createElement('button');
			element.type = 'button';
			element.className = 'menu-item';
			element.textContent = label;
			element.addEventListener('click', action);
			dialog.menu.insertBefore(element, dialog.footer);
			return element;
		}

		function directoryField(dialog, path, onChange) {
			const selected = { value: path || '', button: null };
			selected.button = button(dialog, 'Choose save folder…', async () => {
				selected.button.disabled = true;
				selected.pending = true;
				onChange();
				const result = await send('VELOCE_ANIKOTO_BATCH', { action: 'chooseFolder' });
				if (!dialog.isOpen()) return;
				selected.button.disabled = false;
				selected.pending = false;
				if (result?.error) showVeloceToast(result.error, true);
				if (result?.path) selected.value = result.path;
				onChange();
			});
			return selected;
		}

		function folderLink(destination, series, season) {
			const link = document.createElement('button');
			link.type = 'button';
			link.className = 'batch-review-path';
			link.title = 'Open in file explorer';
			link.addEventListener('click', async () => {
				const result = await send('VELOCE_ANIKOTO_BATCH', {
					action: 'openFolder', baseDirectory: destination.value, series, season
				});
				if (!result || result.error) showVeloceToast(result?.error || 'Could not open the download folder.', true);
			});
			function update() {
				const path = destination.value;
				const separator = /^(?:[a-z]:|\\\\)/i.test(path) ? '\\' : '/';
				link.disabled = !path;
				link.textContent = [path.replace(/[\\/]+$/, ''), 'seasons', season].join(separator);
				link.setAttribute('aria-label', `Open ${link.textContent} in file explorer`);
			}
			update();
			return { link, update };
		}

		async function reviewSingle(source, formats, back, preferred) {
			const dialog = reviewState('Download single', back, 'Loading available qualities…');
			const title = document.querySelector('h1')?.textContent.trim();
			const [rows, destination] = await Promise.all([
				formats(), send('VELOCE_ANIKOTO_BATCH', { action: 'singleFolder', title })
			]);
			trace('Single review ready', { rows: rows.length, hasDefaultFolder: Boolean(destination?.base) });
			if (!dialog.isOpen()) return;
			if (!rows.length) {
				dialog.status.textContent = document.querySelector(serverSelector)
					? 'No downloadable qualities found. Select another Anikoto server and try again.'
					: 'Anikoto hasn’t loaded a video server yet. Wait for the player, then try again.';
				button(dialog, 'Retry qualities', () => void reviewSingle(source, formats, back, preferred));
				return;
			}
			const select = document.createElement('select');
			select.replaceChildren(...rows.map((row, index) => new Option(row.label, String(index))));
			const preferredIndex = rows.findIndex((row) => row.url === preferred?.url);
			if (preferredIndex !== -1) select.selectedIndex = preferredIndex;
			field(dialog, 'Quality', select);
			if (!destination?.folders) {
				dialog.status.textContent = 'Could not load the season folder.';
				return;
			}
			const { folders } = destination;
			const save = directoryField(dialog, destination.base, update);
			const folder = folderLink(save, folders.series, folders.season);
			dialog.menu.insertBefore(folder.link, dialog.footer);
			const submit = button(dialog, 'Download', async () => {
				const row = rows[Number(select.value)];
				trace('Download clicked', { quality: row.label, kind: row.kind, browser: row.browserDownload });
				if (row.browserDownload) {
					row.continueInBrowser();
					dialog.close();
					return;
				}
				submit.disabled = true;
				select.disabled = true;
				save.button.disabled = true;
				dialog.status.textContent = 'Waiting for Veloce to queue the download…';
				const response = await send('VELOCE_ANIKOTO_BATCH', { action: 'download', debug: debug(), payload: {
					url: row.streamUrl || source,
					directUrl: row.kind === 'manifest' ? undefined : row.url,
					pageUrl: source,
					referer: row.referer,
					fileName: row.fileName,
					ext: row.ext,
					baseDirectory: save.value,
					seasonFolders: folders,
					queuedAt: Date.now()
				} });
				trace('Coordinator reply', { accepted: response?.ok === true, job: response?.id, failed: Boolean(response?.error) });
				if (!dialog.isOpen()) return;
				if (response?.ok) dialog.close();
				else {
					select.disabled = false;
					save.button.disabled = false;
					update();
					dialog.status.textContent = response?.error || 'Could not reach the Veloce coordinator.';
				}
			});
			function update() {
				const row = rows[Number(select.value)];
				save.button.hidden = row.browserDownload;
				folder.link.hidden = row.browserDownload;
				folder.update();
				dialog.status.textContent = row.browserDownload ? `${row.label} opens the provider’s download page in your browser.` :
					save.pending ? 'Waiting for the folder picker…' :
					save.value ? row.fileName : `${row.fileName} · Using the Veloce default folder`;
				submit.textContent = row.browserDownload ? 'Continue in browser' : 'Download';
				submit.disabled = !row.browserDownload && save.pending;
			}
			select.addEventListener('change', update);
			update();
		}

		async function reviewBatch(allSeasons, formats, back) {
			const dialog = reviewState(allSeasons ? 'Review seasons' : 'Review episodes', back, 'Loading episodes and available qualities…');
			const available = formats();
			const plan = await send('VELOCE_ANIKOTO_BATCH', { action: 'preview', allSeasons });
			if (!dialog.isOpen()) return;
			if (!plan?.id) {
				dialog.status.textContent = plan?.error || 'Could not load the episode list.';
				return;
			}
			const quality = document.createElement('select');
			quality.add(new Option('Automatic', '0'));
			field(dialog, 'Quality from this episode', quality);
			void available.then((rows) => {
				if (!dialog.isOpen() || quality.disabled) return;
				const heights = [...new Set(rows.filter((row) => !row.browserDownload).map((row) => heightOf(row.label)).filter(Boolean))]
					.sort((a, b) => a - b);
				for (const height of heights) quality.add(new Option(`${height}p`, String(height)));
				quality.value = String(heights.findLast((height) => height <= plan.quality) || 0);
			});
			const save = directoryField(dialog, plan.base, renderList);
			const earlierCount = plan.seasons.reduce((count, season) => count + season.episodes.filter((entry) => entry.earlier).length, 0);
			let startHere = earlierCount > 0;
			if (earlierCount) {
				const range = document.createElement('fieldset');
				range.className = 'batch-review-range';
				const legend = document.createElement('legend');
				legend.textContent = 'Which episodes?';
				range.appendChild(legend);
				for (const option of [
					{ text: `Start at Episode ${plan.currentEpisode}`, value: true },
					{ text: `Include ${earlierCount} earlier ${earlierCount === 1 ? 'episode' : 'episodes'}`, value: false }
				]) {
					const label = document.createElement('label');
					const radio = document.createElement('input');
					radio.type = 'radio';
					radio.name = 'veloce-batch-range';
					radio.checked = option.value === startHere;
					radio.addEventListener('change', () => {
						startHere = option.value;
						renderList();
					});
					label.append(radio, ' ' + option.text);
					range.appendChild(label);
				}
				dialog.menu.insertBefore(range, dialog.footer);
			}
			const list = document.createElement('div');
			list.className = 'batch-review-list';
			list.tabIndex = 0;
			list.setAttribute('aria-label', 'Episodes to download');
			dialog.menu.insertBefore(list, dialog.footer);
			const submit = button(dialog, 'Download', async () => {
				trace('Batch download clicked', { quality: Number(quality.value), allSeasons, startHere });
				const inputs = dialog.menu.querySelectorAll('input, select');
				submit.disabled = true;
				save.button.disabled = true;
				for (const element of inputs) element.disabled = true;
				const result = await send('VELOCE_ANIKOTO_BATCH', {
					action: 'confirm', planId: plan.id, startHere, quality: Number(quality.value), baseDirectory: save.value || undefined, debug: debug()
				});
				trace('Batch coordinator reply', { accepted: result?.ok === true, count: result?.count });
				if (!dialog.isOpen()) return;
				if (result?.ok) {
					dialog.close();
					showVeloceToast(result.retrying ? 'Retrying unavailable episodes…' :
						result.already ? 'This batch is already in the Veloce queue.' :
						`Preparing ${result.count} ${result.count === 1 ? 'episode' : 'episodes'} for the Veloce queue…`);
				} else {
					save.button.disabled = false;
					for (const element of inputs) element.disabled = false;
					renderList();
					dialog.status.textContent = result?.error || 'Could not confirm the batch.';
				}
			});
			if (plan.activeBatch) {
				button(dialog, 'Stop preparing current batch', async () => {
					const result = await send('VELOCE_ANIKOTO_BATCH', { action: 'stop' });
					if (dialog.isOpen()) showVeloceToast(result?.ok ? 'Stopped preparing more episodes.' : 'Could not stop the batch.', !result?.ok);
				});
			}
			function renderList() {
				list.replaceChildren();
				let count = 0;
				for (const season of plan.seasons) {
					const episodes = season.episodes.filter((entry) => !startHere || !entry.earlier);
					if (!episodes.length) continue;
					count += episodes.length;
					const title = document.createElement('h3');
					title.textContent = `${season.title} (${episodes.length})`;
					const { link } = folderLink(save, plan.series, season.folder);
					const entries = document.createElement('ul');
					for (const { number } of episodes) {
						const item = document.createElement('li');
						item.textContent = `Episode ${number}`;
						entries.appendChild(item);
					}
					list.append(title, link, entries);
				}
				submit.disabled = count === 0 || save.pending;
				const missing = plan.missingSeasons ? ` · ${plan.missingSeasons} season lists unavailable` : '';
				const destination = save.value ? '' : ' · Using the Veloce default folder';
				dialog.status.textContent = `${count} ${count === 1 ? 'episode' : 'episodes'}${missing}${destination}`;
			}
			renderList();
		}

		function downloadChoices(source, preferred) {
			let pendingFormats;
			const formats = () => pendingFormats ||= readFormats(source, preferred).catch(() => {
				trace('Quality discovery failed');
				return [];
			}).finally(() => { pendingFormats = undefined; });
			const seasons = send('VELOCE_ANIKOTO_BATCH', { action: 'catalog' });
			function open() {
				const dialog = openBatchDialog('Anikoto download');
				button(dialog, 'Download single', () => void reviewSingle(source, formats, open, preferred));
				button(dialog, 'Download episodes', () => void reviewBatch(false, formats, open));
				void seasons.then((result) => {
					if (dialog.isOpen() && result?.count > 1) {
						button(dialog, 'Download seasons', () => void reviewBatch(true, formats, open));
					}
				});
			}
			open();
		}

		function format(href, label, type, referer, nativeLink, height) {
			const url = URL.parse(href, location.href);
			if (!url || url.protocol !== 'https:' || url.username || url.password) return null;
			const manifest = manifestType.test(url.pathname);
			const ext = fileType.exec(url.pathname)?.[0] || (type === 'mp4' || type === 'video/mp4' ? '.mp4' : '');
			const title = document.querySelector('h1')?.textContent.trim() ||
				document.title.replace(/\s+-\s+Anikoto\s*$/i, '').trim();
			return {
				id: url.href, label: label || 'Video', height: height || heightOf(label), url: url.href, source: 'anikoto',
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
			for (const control of document.querySelectorAll(downloadControlSelector)) {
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
			const wrapper = document.querySelector('#w-media') || document.querySelector('#player-wrapper');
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
					if (player) {
						finish(player);
					} else if (!selected) {
						const servers = [...document.querySelectorAll(serverSelector)].filter((item) => item.getClientRects().length);
						const server = servers.find((item) => item.matches('.active')) || servers[0];
						if (server) {
							selected = true;
							trace('Activating player server', { count: servers.length });
							server.click();
						}
					}
				};
				const observer = new MutationObserver(inspect);
				const timeout = setTimeout(() => finish(null), 4500);
				observer.observe(wrapper.closest('#w-media') || document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-link-id'] });
				inspect();
			});
		}

		async function readFormats(source, preferred) {
			if (!captureActive() || location.href.split('#')[0] !== source) return [];
			const listed = siteFormats();
			if (preferred) listed.unshift(preferred);
			const ordered = (rows) => {
				const byUrl = new Map();
				for (const row of rows) {
					const previous = byUrl.get(row.url);
					if (!previous || (!previous.height && row.height)) byUrl.set(row.url, row);
				}
				return [...byUrl.values()].sort((a, b) => (a.height || Infinity) - (b.height || Infinity));
			};
			trace('Quality discovery started', { siteLinks: listed.length });

			let player = document.querySelector(playerSelector);
			if (!player) {
				playerRequest ||= preparePlayer().finally(() => { playerRequest = null; });
				player = await playerRequest;
			}
			if (location.href.split('#')[0] !== source) return [];
			const rows = [...listed, ...siteFormats()];
			const frameUrl = player?.tagName === 'IFRAME' ? player.src : null;
			if (frameUrl) {
				trace('Inspecting player frame', { host: new URL(frameUrl).hostname });
				const info = await send('VELOCE_ANIKOTO_PLAYER_SOURCES', { frameUrl, debug: debug() });
				if (location.href.split('#')[0] !== source) return [];
				if (!player.isConnected || player.src !== frameUrl) return ordered(rows);
				if (!info?.encrypted) {
					for (const entry of info?.sources ?? []) {
						const row = format(entry.url, entry.label, entry.type, frameUrl, undefined, entry.height);
						if (row?.ext) rows.push(row);
					}
				}
			} else if (player && !player.mediaKeys && !player.srcObject) {
				const href = player.currentSrc || player.src;
				const row = href && format(href, 'Video', '', source);
				if (row?.ext) rows.push(row);
			}
			const formats = ordered(rows);
			trace('Qualities discovered', { qualities: formats.map(({ label, kind }) => ({ label, kind })), playerFound: Boolean(player) });
			return formats;
		}

		const viewportObserver = isHost() ? new IntersectionObserver((entries) => {
			for (const { target, isIntersecting } of entries) {
				if (!isIntersecting || !captureActive() || !target.isConnected) continue;
				if (target === lastFrame) {
					scan();
					continue;
				}
				const url = URL.parse(target.href);
				if (!url || url.origin !== location.origin || !episodePath.test(url.pathname)) continue;
				if (shouldAttemptBadge(url.href, target) && placeBadge(url.href, target, url.href, false, () => location.assign(url.href))) {
					target.setAttribute(ctx.SCANNED_ATTR, '1');
				}
				viewportObserver.unobserve(target);
			}
		}) : null;

		function scan() {
			if (!captureActive()) return;
			if (location.pathname === '/' || location.pathname === '/home') {
				document.querySelectorAll(catalogSelector).forEach((a) => {
					if (!a.hasAttribute(ctx.SCANNED_ATTR)) viewportObserver?.observe(a);
				});
				return true;
			}
			if (!episodePath.test(location.pathname)) return;
			const player = document.querySelector(playerSelector) || document.querySelector(placeholderSelector);
			const source = location.href.split('#')[0];
			if (playerBadge && (playerBadge !== source || lastFrame !== player)) removeBadge(playerBadge);
			if (lastFrame !== player) {
				if (lastFrame) viewportObserver?.unobserve(lastFrame);
				lastFrame = player;
				if (player) viewportObserver?.observe(player);
			}
			if (player && shouldAttemptBadge(source, player) && placeBadge(source, player, source, false, () => downloadChoices(source))) {
				playerBadge = source;
				player.setAttribute(ctx.SCANNED_ATTR, '1');
			}
			return true;
		}

		return {
			id: 'anikoto',
			isHost,
			scan,
			isPlayerPlaceholder: (element) => element?.matches?.(placeholderSelector) === true,
			disconnect() {
				viewportObserver?.disconnect();
				lastFrame = null;
			},
			isElementForeground(element) {
				if (element.matches(playerSelector + ', ' + placeholderSelector)) return Boolean(visiblePlayerRect(element));
				if (element.matches(catalogSelector)) return Boolean(clipRectToViewport(element.getBoundingClientRect()));
				return null;
			},
			handleMutationNodes(nodes) {
				const selector = playerSelector + ', ' + placeholderSelector + ', ' + catalogSelector;
				if (nodes.some((node) => node.matches?.(selector) || node.querySelector?.(selector))) scan();
				return episodePath.test(location.pathname) || location.pathname === '/' || location.pathname === '/home';
			},
			handleDocumentClick(event) {
				if (!captureActive() || event.defaultPrevented || event.button !== 0 ||
					event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
				const link = event.target.closest?.(downloadSelector);
				const row = link && format(link.href, link.textContent.trim(), '', location.href, link);
				const control = event.target.closest?.(downloadControlSelector);
				if (!row && !control) return false;
				event.preventDefault();
				event.stopImmediatePropagation();
				downloadChoices(location.href.split('#')[0], row);
				return true;
			}
		};
	});
})();
