// Factories are registered at document start. Only the current route's factory runs.
(function () {
	const factories = new Map();

	globalThis.__veloceRegisterSite = (id, factory) => factories.set(id, factory);
	globalThis.__veloceCreateSiteHandler = (ctx, url = new URL(location.href)) =>
		factories.get(globalThis.__veloceMedia.siteId(url))?.(ctx) || null;
})();
