(function () {
	const viewerControl = 'button[aria-label="Download"], [role="button"][data-tooltip="Download"], a[href*="export=download"], a[href^="https://drive.usercontent.google.com/download"]';
	const confirmationControl = 'form#download-form #uc-download-link';
	const { driveFileId } = globalThis.__veloceBrowserDownloads;
	const viewerMetadata = 'meta[property="og:title"], meta[property="og:url"], meta[itemprop="url"]';
	const previewMedia = 'video, iframe[src*="youtube.googleapis.com/embed/"], iframe[src*="youtube.com/embed/"], iframe[src*="youtube-nocookie.com/embed/"]';

	window.__veloceRegisterSite?.('googledrive', (ctx) => {
		const { captureActive, clipRectToViewport, visiblePlayerRect, openBrowserDownloadReview, placeBadge, removeBadge, shouldAttemptBadge } = ctx;
		let badgeKey;

		function isConfirmation() {
			return location.hostname === 'drive.usercontent.google.com' && location.pathname === '/download';
		}

		function isHost() {
			return location.protocol === 'https:' && (isConfirmation() || (
				location.hostname === 'drive.google.com' &&
				/^\/file\/(?:u\/\d+\/)?d\/[a-z0-9_-]+\/(?:view|preview)\/?$/i.test(location.pathname)
			));
		}

		function isUsable(control) {
			if (!control?.isConnected || control.disabled || control.getAttribute('aria-disabled') === 'true') return false;
			const style = getComputedStyle(control);
			return style.visibility === 'visible' && !!clipRectToViewport(control.getBoundingClientRect());
		}

		function findControl() {
			const selector = isConfirmation() ? confirmationControl : viewerControl;
			return [...document.querySelectorAll(selector)].find((control) =>
				isUsable(control) && (control.tagName !== 'A' || driveFileId(control.href) === driveFileId(location.href)));
		}

		function hasFileMetadata() {
			if (isConfirmation()) return false;
			const title = document.querySelector('meta[property="og:title"]')?.content.trim();
			const url = URL.parse(document.querySelector('meta[property="og:url"], meta[itemprop="url"]')?.content || '');
			if (!title || !url || url.origin !== location.origin) return false;
			const id = /^\/file\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/(?:view|preview))?\/?$/i.exec(url.pathname)?.[1];
			return !!id && id === driveFileId(location.href);
		}

		function previewRect(element) {
			if (isConfirmation() || !element.matches?.(previewMedia)) return null;
			if (element.tagName === 'IFRAME') {
				const frame = URL.parse(element.src);
				if (frame?.protocol !== 'https:' || !['youtube.googleapis.com', 'youtube.com', 'www.youtube.com', 'www.youtube-nocookie.com'].includes(frame.hostname) ||
					!frame.pathname.startsWith('/embed/')) return null;
			}
			const box = visiblePlayerRect(element);
			return box && box.width >= 120 && box.height >= 80 ? box : null;
		}

		function findPreview() {
			let player;
			let area = 0;
			for (const element of document.querySelectorAll(previewMedia)) {
				const box = previewRect(element);
				if (!box || box.width * box.height <= area) continue;
				player = element;
				area = box.width * box.height;
			}
			return player;
		}

		function coordinatorLink(control) {
			const id = driveFileId(location.href);
			if (!id) return null;
			const current = new URL(location.href);
			const source = new URL('https://drive.usercontent.google.com/download');
			source.searchParams.set('id', id);
			source.searchParams.set('export', 'download');
			const account = current.searchParams.get('authuser') || /^\/file\/u\/(\d+)\//.exec(current.pathname)?.[1];
			if (account != null) source.searchParams.set('authuser', account);
			const resourceKey = current.searchParams.get('resourcekey');
			if (resourceKey) source.searchParams.set('resourcekey', resourceKey);

			const form = control?.form;
			const action = form && URL.parse(form.action);
			if (!isConfirmation() || action?.origin !== source.origin || action.pathname !== source.pathname || form.method !== 'get') {
				return { sourceUrl: source.href, directUrl: source.href };
			}
			const fields = new FormData(form);
			if (fields.get('id') !== id) return { sourceUrl: source.href, directUrl: source.href };
			for (const key of ['authuser', 'resourcekey']) {
				const value = fields.get(key);
				if (typeof value === 'string' && value) source.searchParams.set(key, value);
			}
			const direct = new URL(source);
			for (const key of ['confirm', 'uuid', 'at']) {
				const value = fields.get(key);
				if (typeof value === 'string' && value) direct.searchParams.set(key, value);
			}
			return { sourceUrl: source.href, directUrl: direct.href, confirmed: true };
		}

		function openReview(control) {
			const confirmation = isConfirmation();
			const fileInfo = confirmation ? document.querySelector('.uc-name-size') : null;
			const viewerTitle = document.querySelector('meta[property="og:title"]')?.content || document.title;
			const fileName = fileInfo?.querySelector('a')?.textContent?.trim() ||
				viewerTitle.replace(/\s*[-–—]\s*Google Drive\s*$/i, '').trim() || 'Google Drive file';
			const sizeLabel = fileInfo?.textContent?.match(/\(([\d.,]+\s*[KMGTP]?i?B?)\)\s*$/i)?.[1];
			const link = coordinatorLink(control);
			const fileId = driveFileId(location.href);
			openBrowserDownloadReview(control || findPreview() || document.documentElement, location.href, fileName, () => {
				if (driveFileId(location.href) !== fileId || (confirmation && findControl() !== control)) {
					throw new Error('Drive changed the download. Open the review again.');
				}
				if (!link || (confirmation && !link.confirmed)) throw new Error('Drive did not provide a matching download link.');
				// Navigate this tab directly. Drive’s viewer button otherwise opens
				// a separate tab for its confirmation page or attachment.
				location.assign(link.directUrl);
			}, sizeLabel, link);
		}

		function scan() {
			if (!captureActive() || !isHost()) return;
			const control = findControl();
			const key = location.href.split('#')[0];
			if (badgeKey && badgeKey !== key) removeBadge(badgeKey);
			const confirmedPage = hasFileMetadata();
			if (!control && !confirmedPage) return true;
			const anchor = findPreview() || control || document.documentElement;
			if (!shouldAttemptBadge(key, anchor)) return;
			if (placeBadge(key, anchor, key, false, () => {
				const current = findControl();
				if (current || hasFileMetadata()) openReview(current);
			})) {
				badgeKey = key;
			}
			return true;
		}

		return {
			id: 'googledrive',
			isHost,
			scan,
			isElementForeground(element) {
				if (element === document.documentElement) return hasFileMetadata();
				if (!isConfirmation() && element.matches?.(previewMedia)) return !!previewRect(element);
				if (!element.matches?.(viewerControl + ', ' + confirmationControl)) return null;
				return isUsable(element);
			},
			handleDocumentClick(event) {
				if (!captureActive() || !isHost() || event.defaultPrevented ||
					event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false;
				const control = findControl();
				if (!control || !control.contains(event.target)) return false;
				event.preventDefault();
				event.stopImmediatePropagation();
				openReview(control);
				return true;
			},
			handleMutationNodes(nodes) {
				const selector = isConfirmation() ? confirmationControl : viewerControl + ', ' + previewMedia + ', ' + viewerMetadata;
				if (globalThis.__veloceMedia.hasAddedElement(nodes, selector)) scan();
				return true;
			}
		};
	});
})();
