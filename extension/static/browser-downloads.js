// Keep provider links that need a browser session out of Veloce capture.
(function () {
	function driveDownloadSource(url) {
		try {
			const link = new URL(url);
			if (link.protocol !== 'https:' || !(
				(link.hostname === 'drive.usercontent.google.com' && link.pathname === '/download') ||
				(link.hostname === 'drive.google.com' && link.pathname === '/uc')
			)) return null;

			const id = link.searchParams.get('id') ?? '';
			if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
			const page = new URL(`https://drive.google.com/file/d/${id}/view`);
			const resourceKey = link.searchParams.get('resourcekey');
			if (resourceKey) page.searchParams.set('resourcekey', resourceKey);
			return page.href;
		} catch {
			return null;
		}
	}

	function driveFileId(url) {
		const source = driveDownloadSource(url);
		try {
			const page = new URL(source || url);
			if (page.protocol !== 'https:' || page.hostname !== 'drive.google.com') return null;
			return /^\/file\/(?:u\/\d+\/)?d\/([a-z0-9_-]+)\/(?:view|preview)\/?$/i.exec(page.pathname)?.[1] ?? null;
		} catch {
			return null;
		}
	}

	function isOpenDriveDownload(url) {
		try {
			const link = new URL(url);
			return link.protocol === 'https:' && (
				(/^(?:[a-z0-9-]+\.)*opendrive\.com$/i.test(link.hostname) && /^\/download\/[a-z0-9_-]+\/?$/i.test(link.pathname)) ||
				(link.hostname === 'od.lk' && /^\/d\/[a-z0-9_-]+(?:\/|$)/i.test(link.pathname))
			);
		} catch {
			return false;
		}
	}

	function browserOwnsDownload(url) {
		return Boolean(driveDownloadSource(url)) || isOpenDriveDownload(url);
	}

	globalThis.__veloceBrowserDownloads = Object.freeze({ driveDownloadSource, driveFileId, browserOwnsDownload });
})();
