<script lang="ts">
	import {
		isConnected,
		wsClient,
		selectedDirectory,
		downloads,
		downloadIndex,
		episodeGroups,
		downloadActionError,
		repeatDownload,
		answerRepeatDownload,
		pickerError,
		interceptEnabled,
		settings,
		type DownloadItem,
		type EpisodeGroup,
		type PlaylistTrack,
		type VeloceSettings
	} from '$lib/wsClient';
	import { onMount } from 'svelte';

	let downloadUrl = $state('');
	let fileName = $state('');
	let submittingDownload = $state(false);
	let submissionError = $state('');
	let baseDirectory = $state('');
	let threadCount = $state(8);
	let asPlaylist = $state(false);
	let showSettings = $state(false);
	let confirmBrowserReset = $state(false);

	// Local editable copies of server settings (synced when the store updates).
	let sMaxConcurrent = $state(10);
	let sDefaultThreads = $state(8);
	let sMaxRateMB = $state(0);
	let sEngineQuiet = $state(true);
	let plMediaType = $state<'audio' | 'video'>('audio');
	let plVideoQuality = $state<'1080' | '720' | '480' | '360' | 'best'>('720');
	let plAudioFallback = $state<'video' | 'skip'>('video');

	$effect(() => {
		const s = $settings as VeloceSettings | null;
		if (s) {
			sMaxConcurrent = s.maxConcurrentDownloads;
			sDefaultThreads = s.defaultThreads;
			sMaxRateMB = Math.round((s.maxRateBytes / (1024 * 1024)) * 10) / 10;
			sEngineQuiet = s.engineQuiet;
			if (s.playlistFormats) {
				plMediaType = s.playlistFormats.mediaType;
				plVideoQuality = s.playlistFormats.videoQuality;
				plAudioFallback = s.playlistFormats.audioMissingFallback;
			}
		}
	});

	async function resetBrowserData() {
		try {
			await Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]);
			localStorage.removeItem('veloce_base_dir');
			chrome.runtime.reload();
		} catch {
			downloadActionError.set('Could not clear Veloce browser data.');
		}
	}

	function saveSettings() {
		wsClient.updateSettings({
			maxConcurrentDownloads: sMaxConcurrent,
			defaultThreads: sDefaultThreads,
			maxRateBytes: Math.round(sMaxRateMB * 1024 * 1024),
			engineQuiet: sEngineQuiet,
			playlistFormats: {
				mediaType: plMediaType,
				videoQuality: plVideoQuality,
				audioMissingFallback: plAudioFallback
			}
		});
	}

	const groupsById = $derived(new Map($episodeGroups.map((group) => [group.id, group])));
	const downloadList = $derived.by(() => {
		const groupedIds = new Set(
			$episodeGroups.flatMap((group) => group.episodes.map((episode) => episode.jobId))
		);
		return [
			...$episodeGroups.flatMap((group) => group.hidden ? [] : [{
				id: group.id, fileName: group.title, queuedAt: group.queuedAt
			}]),
			...[...downloadIndex.values()].filter((item) => !groupedIds.has(item.id))
		].sort((a, b) => (b.queuedAt ?? 0) - (a.queuedAt ?? 0));
	});
	let downloadSearch = $state('');
	let downloadSearchTerms = $derived(searchTerms(downloadSearch));
	let matchingDownloads = $derived(
		downloadSearchTerms.length ? downloadList.filter((item) => matchesSearch(item.fileName, downloadSearchTerms)) : downloadList
	);
	let openPlaylist = $state<string | null>(null);
	let playlistTracks = $state<PlaylistTrack[] | null>(null);
	let trackSearch = $state('');
	let trackSearchTerms = $derived(searchTerms(trackSearch));
	const openGroup = $derived(openPlaylist ? groupsById.get(openPlaylist) : undefined);
	let openedTracks = $derived(openGroup ? episodeGroupItem(openGroup).episodeTracks : playlistTracks);
	let matchingTracks = $derived(
		trackSearchTerms.length ? openedTracks?.filter((track) => matchesSearch(track.title, trackSearchTerms)) ?? [] : openedTracks ?? []
	);
	let tracksUnavailable = $state(false);
	let openedPlaylistRevision = $derived.by(() => {
		const job = openPlaylist ? downloads.get(openPlaylist) : undefined;
		return job ? `${job.id}/${job.playlistCurrent ?? 0}/${job.status}` : '';
	});

	function togglePlaylist(id: string) {
		openPlaylist = openPlaylist === id ? null : id;
		playlistTracks = null;
		trackSearch = '';
		tracksUnavailable = false;
	}

	function searchTerms(query: string): string[] {
		return query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
	}

	function matchesSearch(title: string, terms: string[]): boolean {
		const name = title.toLocaleLowerCase();
		return terms.every((term) => name.includes(term));
	}

	$effect(() => {
		const id = openPlaylist;
		if (!id || !openedPlaylistRevision) return;
		let cancelled = false;
		void wsClient.playlistTracks(id).then((tracks) => {
			if (cancelled) return;
			if (tracks) playlistTracks = tracks;
			tracksUnavailable = tracks === null;
		}).catch(() => {
			if (!cancelled) tracksUnavailable = true;
		});
		return () => { cancelled = true; };
	});

	const inputClass =
		'w-full bg-[#000d1f] border border-white/30 px-3 py-2 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-white';

	function episodeGroupItem(group: EpisodeGroup): DownloadItem & { episodeTracks: PlaylistTrack[] } {
		let downloaded = 0, total = 0, speedBps = 0;
		const episodeTracks = group.episodes.map((episode, index): PlaylistTrack => {
			const child = episode.jobId ? downloads.get(episode.jobId) : undefined;
			downloaded += child?.downloaded ?? 0;
			total += child?.total ?? 0;
			speedBps += child?.speedBps ?? 0;
			const status = child?.status ?? (episode.outcome === 'existing' ? 'completed'
				: episode.outcome === 'unavailable' || group.finished ? 'error' : 'queued');
			return { index, title: episode.title, sourceUrl: episode.sourceUrl, status,
				error: status === 'error' ? readableFailure(episode.error || child?.error, true) : undefined,
				attempts: episode.attempts, advice: episode.advice };
		});
		const saved = episodeTracks.filter((track) => track.status === 'completed').length;
		const count = episodeTracks.length;
		const downloading = episodeTracks.some((track) => track.status === 'downloading');
		const queued = episodeTracks.some((track) => track.status === 'queued');
		const status = saved === count ? 'completed' : group.mode === 'paused' ? 'paused'
			: group.mode === 'stopped' ? 'error' : downloading ? 'downloading'
			: queued || !group.finished || group.retryPending ? 'queued' : 'error';
		return {
			id: group.id, fileName: group.title, sourceUrl: group.sourceUrl, queuedAt: group.queuedAt, updatedAt: group.queuedAt,
			isPlaylist: true, episodeTracks, episodeMode: group.mode, playlistCurrent: saved, playlistTotal: count,
			episodeRetryPending: group.retryPending,
			status, downloaded, total, speedBps, etaSecs: 0,
			error: group.mode === 'stopped' ? 'The batch was cancelled. Completed episodes are still available.'
				: status === 'error' && group.settled ? 'Automatic retries ended. Show episodes for the last failure and what to try next.'
				: status === 'error' ? 'Some episodes need another attempt. Retry the batch to refresh their links.' : undefined
		};
	}

	function readableFailure(error: string | undefined, episode = false): string {
		if (!error) return episode ? 'No usable download link was found. Retry or open the episode.' : 'The download stopped before it finished.';
		if (/403|410|forbidden|reject(?:ed)? the stream|expired/i.test(error)) return 'The source link expired or was rejected. Open the source page to refresh it.';
		if (/resolve host|name resolution|timed?\s*out|error sending request|connection (?:reset|refused)|failed to connect/i.test(error)) {
			return 'The connection to the source was interrupted. Retry when you’re back online.';
		}
		if (/yt-dlp|ffmpeg|traceback|status code|process exited/i.test(error)) return 'The video stream stopped before it could be saved. Retry or open the source page.';
		return error.split('\n')[0];
	}

	function statusText(d: DownloadItem): string {
		if (d.episodeMode === 'stopped') return 'Cancelled';
		if (d.episodeTracks && d.status === 'error') return 'Needs attention';
		if (d.episodeRetryPending && d.status === 'queued') return 'Retry scheduled';
		if (d.status === 'error') return d.failureTitle ?? 'Failed';
		if (d.activity === 'resuming') return 'Resuming…';
		if (d.activity === 'retrying') return 'Retrying…';
		if (d.activity === 'refreshingLink') return 'Retrying with a fresh link…';
		if (d.status === 'downloading' && !d.speedBps && !d.isPlaylist) return 'Waiting for data…';
		return d.status.charAt(0).toUpperCase() + d.status.slice(1);
	}

	function pct(d: DownloadItem): number {
		if (d.episodeTracks) return d.playlistTotal ? (d.playlistCurrent ?? 0) / d.playlistTotal * 100 : 0;
		if (!d.total) return 0;
		return Math.min(100, Math.round((d.downloaded / d.total) * 100));
	}

	function formatBytes(bytes: number): string {
		if (!bytes) return '0 B';
		const units = ['B', 'KB', 'MB', 'GB'];
		const i = Math.floor(Math.log(bytes) / Math.log(1024));
		return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
	}

	function formatEta(secs: number): string {
		if (!secs || secs <= 0) return '--';
		if (secs < 60) return `${Math.round(secs)}s`;
		if (secs < 3600) return `${Math.floor(secs / 60)}m ${Math.round(secs % 60)}s`;
		return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
	}

	onMount(() => {
		const saved = localStorage.getItem('veloce_base_dir');
		if (saved) baseDirectory = saved;
	});

	$effect(() => {
		localStorage.setItem('veloce_base_dir', baseDirectory);
	});

	$effect(() => {
		if ($selectedDirectory) baseDirectory = $selectedDirectory;
	});

	async function handleDownload() {
		if (!downloadUrl || submittingDownload) return;
		const submittedUrl = downloadUrl;
		const submittedName = fileName;
		let extractedName = submittedName;
		if (!extractedName) {
			try {
				extractedName = new URL(submittedUrl).pathname.split('/').filter(Boolean).pop() || 'download_file';
			} catch {
				extractedName = 'download_file';
			}
		}
		submittingDownload = true;
		submissionError = '';
		try {
			const result = await wsClient.sendDownloadRequest(submittedUrl, extractedName, baseDirectory, threadCount, asPlaylist);
			if (!result?.ok) throw new Error();
			if (downloadUrl === submittedUrl && fileName === submittedName) {
				downloadUrl = '';
				fileName = '';
			}
		} catch {
			submissionError = 'Could not send the download. Check the coordinator connection and try again.';
		} finally {
			submittingDownload = false;
		}
	}
</script>

<div class="flex flex-col gap-5">
	<!-- Status -->
	<div class="flex items-center justify-between border border-white/25 px-3 py-2">
		<div class="flex items-center gap-2">
			<span
				class="inline-block w-2 h-2"
				style="background: {$isConnected ? '#fff' : '#ff4444'}"
			></span>
			<span class="text-xs font-medium">
				{$isConnected ? 'Coordinator online' : 'Coordinator offline'}
			</span>
		</div>
		<label class="flex items-center gap-2 text-[10px] uppercase tracking-wider opacity-70 cursor-pointer">
			<input
				type="checkbox"
				checked={$interceptEnabled}
				onchange={(e) => wsClient.setInterceptEnabled((e.target as HTMLInputElement).checked)}
				class="accent-white"
			/>
			Intercept
		</label>
	</div>

	{#if !$isConnected}
		<p class="text-xs opacity-60 leading-relaxed">
			Run <code class="opacity-80">veloce start</code> or open Veloce Desktop to connect.
		</p>
	{/if}

	<!-- Form -->
	<div class="flex flex-col gap-3">
		<div>
			<label for="url" class="block text-[10px] uppercase tracking-widest opacity-60 mb-1">URL</label>
			<input id="url" type="url" bind:value={downloadUrl} placeholder="https://…" class={inputClass} />
		</div>

		<div>
			<label for="filename" class="block text-[10px] uppercase tracking-widest opacity-60 mb-1">Filename</label>
			<input id="filename" type="text" bind:value={fileName} placeholder="optional" class={inputClass} />
		</div>

		<div>
			<label for="basedir" class="block text-[10px] uppercase tracking-widest opacity-60 mb-1">Save to</label>
			<div class="flex gap-2">
				<input
					id="basedir"
					type="text"
					bind:value={baseDirectory}
					placeholder="~/Downloads/Veloce"
					class={inputClass}
				/>
				<button
					type="button"
					onclick={() => wsClient.requestDirectoryPicker()}
					class="shrink-0 border border-white/30 px-2 text-white hover:bg-[#002a55] cursor-pointer"
					title="Pick folder"
				>…</button>
			</div>
			{#if $pickerError}
				<p class="text-[11px] mt-1 opacity-70">{$pickerError}</p>
			{/if}
		</div>

		<div>
			<label for="threads" class="block text-[10px] uppercase tracking-widest opacity-60 mb-1">Connections</label>
			<select id="threads" bind:value={threadCount} class={inputClass}>
				<option value={1}>1</option>
				<option value={4}>4</option>
				<option value={8}>8</option>
				<option value={16}>16</option>
				<option value={32}>32</option>
			</select>
		</div>

		<label class="flex items-center gap-2 text-[11px] opacity-80 cursor-pointer">
			<input type="checkbox" bind:checked={asPlaylist} class="accent-white" />
			Treat URL as a playlist (one job — format from Settings below)
		</label>

		<button
			disabled={!$isConnected || !downloadUrl || submittingDownload}
			onclick={handleDownload}
			class="w-full border border-white py-2 text-sm font-medium hover:bg-[#002a55] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
		>
			{submittingDownload ? 'Sending…' : 'Download'}
		</button>
		{#if submissionError}<p class="text-xs" role="alert">{submissionError}</p>{/if}
	</div>

	<!-- Settings -->
	<div class="border border-white/20">
		<button
			type="button"
			onclick={() => (showSettings = !showSettings)}
			class="w-full flex items-center justify-between px-3 py-2 text-[10px] uppercase tracking-widest opacity-70 hover:bg-[#002a55] cursor-pointer"
		>
			<span>Settings</span>
			<span>{showSettings ? '▲' : '▼'}</span>
		</button>
		{#if showSettings}
			<div class="flex flex-col gap-3 p-3 border-t border-white/15">
				<div>
					<label for="maxc" class="block text-[10px] uppercase tracking-widest opacity-60 mb-1">Max concurrent downloads</label>
					<input id="maxc" type="number" min="1" max="64" bind:value={sMaxConcurrent} class={inputClass} />
				</div>
				<div>
					<label for="dthreads" class="block text-[10px] uppercase tracking-widest opacity-60 mb-1">Default connections</label>
					<input id="dthreads" type="number" min="1" max="64" bind:value={sDefaultThreads} class={inputClass} />
				</div>
				<div>
					<label for="rate" class="block text-[10px] uppercase tracking-widest opacity-60 mb-1">Speed cap (MB/s, 0 = unlimited)</label>
					<input id="rate" type="number" min="0" step="0.1" bind:value={sMaxRateMB} class={inputClass} />
				</div>
				<label class="flex items-center gap-2 text-[11px] opacity-80 cursor-pointer">
					<input type="checkbox" bind:checked={sEngineQuiet} class="accent-white" />
					Quiet engine (no terminal progress bars)
				</label>
				<div class="border-t border-white/15 pt-3 mt-1">
					<p class="text-[10px] uppercase tracking-widest opacity-60 mb-2">Playlist downloads</p>
					<div class="flex flex-col gap-2">
						<label class="text-[11px] opacity-80">Media type
							<select bind:value={plMediaType} class="{inputClass} mt-1">
								<option value="audio">Audio only (preferred)</option>
								<option value="video">Video with audio</option>
							</select>
						</label>
						<label class="text-[11px] opacity-80">Video quality (when video or fallback)
							<select bind:value={plVideoQuality} class="{inputClass} mt-1">
								<option value="1080">1080p (step down if missing)</option>
								<option value="720">720p (step down if missing)</option>
								<option value="480">480p (step down if missing)</option>
								<option value="360">360p</option>
								<option value="best">Best available</option>
							</select>
						</label>
						<label class="text-[11px] opacity-80">If audio-only and no audio stream
							<select bind:value={plAudioFallback} class="{inputClass} mt-1">
								<option value="video">Download video at quality above</option>
								<option value="skip">Skip track</option>
							</select>
						</label>
					</div>
				</div>
				<button
					type="button"
					disabled={!$isConnected}
					onclick={saveSettings}
					class="w-full border border-white py-1.5 text-xs font-medium hover:bg-[#002a55] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
				>
					Save settings
				</button>
				{#if confirmBrowserReset}
					<div class="flex flex-col gap-2 text-xs">
						<p>Clear Veloce’s browser preferences and reload the extension?</p>
						<div class="flex gap-2">
							<button type="button" class="border border-white/25 px-2 py-1" onclick={() => confirmBrowserReset = false}>Cancel</button>
							<button type="button" class="border border-white px-2 py-1" onclick={resetBrowserData}>Clear and reload</button>
						</div>
					</div>
				{:else}
					<button type="button" class="text-xs self-start hover:underline" onclick={() => confirmBrowserReset = true}>Reset browser data</button>
				{/if}
			</div>
		{/if}
	</div>

	{#snippet completedIcon()}
		<span data-completed-icon aria-hidden="true"
			class="inline-flex size-3 shrink-0 items-center justify-center rounded-full bg-emerald-400 text-[9px] leading-none font-bold text-[#052919]">✓</span>
	{/snippet}

	<!-- Queue -->
	{#if $downloadActionError}
		<p class="text-xs" role="alert">{$downloadActionError}</p>
	{/if}
	{#if $repeatDownload}
		{@const request = $repeatDownload}
		<div class="border border-white/25 p-2 text-xs" role="alert">
			<p>Download another copy of {request.fileName}?</p>
			<div class="mt-2 flex gap-2">
				<button type="button" class="border border-white/25 px-2 py-1 cursor-pointer" onclick={() => answerRepeatDownload(request.notificationId, false)}>Keep original</button>
				<button type="button" class="border border-white px-2 py-1 cursor-pointer" onclick={() => answerRepeatDownload(request.notificationId, true)}>Download another copy</button>
			</div>
		</div>
	{/if}
	{#if downloadList.length > 0}
		<div class="flex flex-col gap-2">
			<div class="flex items-baseline justify-between gap-2">
				<label for="download-search" class="text-[10px] uppercase tracking-widest opacity-60">Search downloads</label>
				<span class="text-[10px] opacity-60" aria-live="polite">
					{downloadSearchTerms.length ? `${matchingDownloads.length} of ${downloadList.length}` : `${downloadList.length} items`}
				</span>
			</div>
			<input id="download-search" type="search" autocomplete="off" bind:value={downloadSearch}
				placeholder="Filename or playlist name" class={inputClass} />
			{#if matchingDownloads.length === 0}
				<p class="py-2 text-xs opacity-70">No matching downloads.</p>
			{/if}
			{#each matchingDownloads as item (item.id)}
				{@const group = groupsById.get(item.id)}
				{@const d = group ? episodeGroupItem(group) : downloads.get(item.id)!}
				<div class="border border-white/20 p-2 flex flex-col gap-1.5">
					<div class="flex justify-between gap-2 items-start">
						<div class="flex min-w-0 flex-1 items-center gap-1.5">
							{#if d.status === 'completed'}{@render completedIcon()}{/if}
							<span class="text-xs truncate flex-1" title={d.fileName}>{d.fileName}</span>
						</div>
						<span class="text-[9px] uppercase tracking-wider opacity-70 shrink-0" aria-live="polite">{statusText(d)}</span>
					</div>

					{#if d.status === 'error'}
						<p class="text-[11px] opacity-80">{d.episodeTracks ? d.error : readableFailure(d.error)}</p>
						{#if d.browserManaged}
							<p class="text-[11px] opacity-70">Open Source page and use Drive’s Download button. Choose Veloce or the browser in the review.</p>
						{/if}
					{/if}
					{#if d.status !== 'error' || d.episodeTracks}
						<div class="h-1 w-full bg-white/15" role="progressbar"
							aria-label={d.episodeTracks ? 'Episodes saved' : 'Download progress'}
							aria-valuenow={d.status === 'completed' ? 100 : pct(d)}>
							<div
								class="h-full bg-white transition-[width] duration-200"
								style="width: {d.status === 'completed' ? 100 : pct(d)}%"
							></div>
						</div>
						<div class="flex justify-between text-[10px] opacity-60">
							<span>
								{#if d.episodeTracks}
									{d.playlistCurrent} of {d.playlistTotal} episodes saved
								{:else if d.status === 'completed'}
									{formatBytes(d.total || d.downloaded)}
								{:else if d.downloaded || d.total}
									{formatBytes(d.downloaded)}{d.total ? ` / ${formatBytes(d.total)}` : ''}
								{:else if d.status === 'paused'}
									Paused before any data was saved
								{/if}
							</span>
							{#if d.status === 'downloading' && d.speedBps > 0}
								<span>{formatBytes(d.speedBps)}/s · {formatEta(d.etaSecs)}</span>
							{:else if d.status === 'completed'}
								<button type="button" title="Show in folder" onclick={() => wsClient.revealFile(d.id)}
									class="cursor-pointer hover:underline">Done</button>
							{:else if d.total && !d.episodeTracks}
								<span>{pct(d)}%</span>
							{/if}
						</div>
					{/if}
					{#if d.status === 'paused' && (d.downloaded || d.episodeTracks)}
						<p class="text-[11px] opacity-80">{d.downloaded ? 'Resume to continue from saved progress.' : 'Resume to continue preparing episodes.'}</p>
					{/if}

					<div class="flex gap-1 flex-wrap">
						{#if d.status !== 'completed' && d.sourceUrl && /^https?:\/\//i.test(d.sourceUrl)}
							<a href={d.sourceUrl} target="_blank" rel="noopener noreferrer"
								class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55]">Source page</a>
						{/if}
						{#if d.isPlaylist}
							<button type="button" onclick={() => togglePlaylist(d.id)} aria-expanded={openPlaylist === d.id}
								aria-controls={`tracks-${d.id}`}
								class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">
								{openPlaylist === d.id ? (d.episodeTracks ? 'Hide episodes' : 'Hide tracks') : (d.episodeTracks ? 'Show episodes' : 'Show tracks')}
							</button>
						{/if}
						{#if d.status === 'downloading' || d.status === 'queued'}
							<button type="button" onclick={() => wsClient.pauseDownload(d.id)}
								class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">Pause</button>
							<button type="button" onclick={() => wsClient.cancelDownload(d.id)}
								class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">Cancel</button>
						{:else if d.status === 'paused'}
							<button type="button" onclick={() => wsClient.resumeDownload(d.id)}
								class="text-[10px] px-2 py-0.5 border border-white hover:bg-[#002a55] cursor-pointer">Resume</button>
							<button type="button" onclick={() => wsClient.cancelDownload(d.id)}
								class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">Cancel</button>
						{:else if d.status === 'error'}
							{#if d.isPlaylist}
								{#if d.episodeTracks && d.episodeMode !== 'stopped'}
									<button type="button" onclick={() => wsClient.resumeDownload(d.id)}
										class="text-[10px] px-2 py-0.5 border border-white hover:bg-[#002a55] cursor-pointer">Retry episodes</button>
								{/if}
								<button type="button" onclick={() => wsClient.removeDownload(d.id)}
									class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">Remove</button>
							{:else}
								{#if !d.browserManaged}
									<button type="button" onclick={() => wsClient.resumeDownload(d.id)}
										class="text-[10px] px-2 py-0.5 border border-white hover:bg-[#002a55] cursor-pointer">Retry</button>
								{/if}
								<button type="button" onclick={() => wsClient.removeDownload(d.id)}
									class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">Remove</button>
							{/if}
						{:else if d.status === 'completed'}
							<button type="button" onclick={() => wsClient.openFile(d.id)}
								class="text-[10px] px-2 py-0.5 border border-white hover:bg-[#002a55] cursor-pointer">Open</button>
							<button type="button" onclick={() => wsClient.revealFile(d.id)}
								class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">Folder</button>
							<button type="button" onclick={() => wsClient.removeDownload(d.id)}
								class="text-[10px] px-2 py-0.5 border border-white/25 hover:bg-[#002a55] cursor-pointer">Remove</button>
						{/if}
					</div>
					{#if d.isPlaylist && openPlaylist === d.id}
						<div id={`tracks-${d.id}`} class="border-t border-white/20 pt-1">
							{#if tracksUnavailable}
								<p class="text-xs py-1">Could not load the tracks. Close and reopen this list to retry.</p>
							{:else if openedTracks === null}
								<p class="text-xs py-1">Loading tracks…</p>
							{:else if openedTracks.length === 0}
								<p class="text-xs py-1">No tracks are available.</p>
							{:else}
								<div class="flex items-baseline justify-between gap-2 pb-1">
									<label for={`track-search-${d.id}`} class="text-[10px] opacity-70">{d.episodeTracks ? 'Search episodes' : 'Search tracks'}</label>
									{#if trackSearchTerms.length}
										<span class="text-[10px] opacity-70" aria-live="polite">{matchingTracks.length} of {openedTracks.length}</span>
									{/if}
								</div>
								<input id={`track-search-${d.id}`} type="search" autocomplete="off" bind:value={trackSearch}
									placeholder="Track title" class={inputClass} />
								{#if matchingTracks.length === 0}
									<p class="py-2 text-xs opacity-70">No matching tracks.</p>
								{/if}
								<ol class="max-h-60 overflow-y-auto divide-y divide-white/10" aria-label="Playlist tracks">
									{#each matchingTracks as track (track.index)}
										<li class="flex items-center flex-wrap gap-2 py-1.5 text-[11px]">
											<span class="w-5 shrink-0 text-right opacity-60">{track.index + 1}</span>
											{#if track.status === 'completed'}{@render completedIcon()}{/if}
											<span class="flex-1 min-w-0 break-words">{track.title}</span>
											<span class="shrink-0 opacity-70 capitalize">{track.status === 'error' ? 'Failed' : track.status}</span>
											{#if track.status === 'completed'}
												<button type="button" onclick={() => wsClient.openPlaylistTrack(d.id, track.index)}
													aria-label={`Open ${track.title}`}
													class="shrink-0 border border-white/25 px-1.5 hover:bg-[#002a55] cursor-pointer">Open</button>
											{:else if track.sourceUrl && track.status === 'error'}
												<a href={track.sourceUrl} target="_blank" rel="noopener noreferrer"
													class="shrink-0 border border-white/25 px-1.5 hover:bg-[#002a55]">Source page</a>
											{/if}
											{#if track.error}<p class="w-full pl-7 opacity-70">{track.error}</p>{/if}
											{#if track.status === 'error' && track.advice}
												<p class="w-full pl-7 opacity-70">{track.attempts ? `${track.attempts} attempts. ` : ''}{track.advice}</p>
											{/if}
										</li>
									{/each}
								</ol>
							{/if}
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
</div>
