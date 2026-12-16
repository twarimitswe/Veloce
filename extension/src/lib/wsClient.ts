import { writable } from 'svelte/store';
import { SvelteMap } from 'svelte/reactivity';

export const isConnected = writable(false);
export const selectedDirectory = writable<string | null>(null);
export const pickerError = writable<string | null>(null);
export const downloadActionError = writable<string | null>(null);
export const repeatDownload = writable<{notificationId: string; fileName: string} | null>(null);
export const interceptEnabled = writable(true);

export interface PlaylistFormatSettings {
	mediaType: 'audio' | 'video';
	videoQuality: '1080' | '720' | '480' | '360' | 'best';
	audioMissingFallback: 'video' | 'skip';
}

export interface VeloceSettings {
	maxConcurrentDownloads: number;
	defaultThreads: number;
	maxRateBytes: number;
	baseDirectory: string;
	engineQuiet: boolean;
	playlistFormats: PlaylistFormatSettings;
}

export const settings = writable<VeloceSettings | null>(null);

export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'completed' | 'error';

export interface DownloadItem {
	id: string;
	fileName: string;
	sourceUrl?: string;
	browserManaged?: boolean;
	status: DownloadStatus;
	activity?: 'resuming' | 'retrying' | 'refreshingLink';
	failureTitle?: string;
	downloaded: number;
	total: number;
	speedBps: number;
	etaSecs: number;
	error?: string;
	updatedAt: number;
	queuedAt?: number;
	isPlaylist?: boolean;
	playlistCurrent?: number;
	playlistTotal?: number;
	episodeTracks?: PlaylistTrack[];
	episodeMode?: 'running' | 'paused' | 'stopped';
}

export interface PlaylistTrack {
	index: number;
	title: string;
	status: DownloadStatus;
	sourceUrl?: string;
	error?: string;
}

export interface EpisodeGroup {
	id: string;
	title: string;
	sourceUrl: string;
	queuedAt: number;
	mode: 'running' | 'paused' | 'stopped';
	finished: boolean;
	hidden?: boolean;
	episodes: { title: string; sourceUrl: string; jobId?: string; outcome?: 'existing' | 'unavailable' }[];
}

export const downloads = new SvelteMap<string, DownloadItem>();
export const downloadIndex = new SvelteMap<string, Pick<DownloadItem, 'id' | 'fileName' | 'queuedAt'>>();

function updateDownload(item: DownloadItem) {
	const previous = downloadIndex.get(item.id);
	if (!previous || previous.fileName !== item.fileName || previous.queuedAt !== item.queuedAt) {
		downloadIndex.set(item.id, { id: item.id, fileName: item.fileName, queuedAt: item.queuedAt });
	}
	downloads.set(item.id, item);
}

function removeDownload(id: string) {
	downloadIndex.delete(id);
	downloads.delete(id);
}

function replaceDownloads(snapshot: Record<string, DownloadItem>) {
	for (const id of downloads.keys()) {
		if (!Object.hasOwn(snapshot, id)) removeDownload(id);
	}
	for (const item of Object.values(snapshot)) updateDownload(item);
}
export const episodeGroups = writable<EpisodeGroup[]>([]);

const hasChrome = typeof chrome !== 'undefined' && !!chrome.runtime?.id;

function chromeSend<T>(msg: object): Promise<T> {
	return new Promise((resolve, reject) => {
		if (!hasChrome) {
			reject(new Error('Not in extension context'));
			return;
		}
		chrome.runtime.sendMessage(msg, (resp) => {
			if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
			else resolve(resp as T);
		});
	});
}

/** Popup talks to the coordinator only through the background service worker (single WS). */
class VeloceWebSocketClient {
	private keepalivePort: { disconnect(): void } | null = null;
	private listening = false;
	private downloadRevision = 0;
	private groupRevision = 0;

	private handleRuntimeMessage(msg: { type?: string; [key: string]: unknown }) {
		switch (msg.type) {
			case 'VELOCE_ANIKOTO_GROUPS':
				this.groupRevision++;
				episodeGroups.set(Array.isArray(msg.groups) ? msg.groups as EpisodeGroup[] : []);
				break;
			case 'VELOCE_REPEAT_DOWNLOAD':
				if (typeof msg.notificationId === 'string' && typeof msg.fileName === 'string') {
					repeatDownload.set({ notificationId: msg.notificationId, fileName: msg.fileName });
				}
				break;
			case 'VELOCE_REPEAT_CLEARED':
				repeatDownload.update((request) => request?.notificationId === msg.notificationId ? null : request);
				break;
			case 'VELOCE_STATE':
				isConnected.set(!!msg.connected);
				if (msg.selectedDirectory !== undefined) {
					selectedDirectory.set((msg.selectedDirectory as string | null) ?? null);
				}
				if (msg.downloads && typeof msg.downloads === 'object') {
					this.downloadRevision++;
					replaceDownloads(msg.downloads as Record<string, DownloadItem>);
				}
				break;
			case 'VELOCE_DOWNLOAD_UPDATE':
				if (msg.download) {
					const d = msg.download as DownloadItem;
					this.downloadRevision++;
					updateDownload({ ...d, updatedAt: Date.now() });
				}
				break;
			case 'VELOCE_DOWNLOAD_REMOVED':
				if (typeof msg.downloadId === 'string') {
					this.downloadRevision++;
					removeDownload(msg.downloadId);
				}
				break;
			case 'VELOCE_DIRECTORY':
				pickerError.set(null);
				selectedDirectory.set((msg.path as string | null) ?? null);
				break;
			case 'VELOCE_PICKER_ERROR':
				pickerError.set((msg.error as string) ?? 'Folder picker unavailable.');
				break;
			case 'VELOCE_FILE_ACTION_ERROR':
				downloadActionError.set((msg.error as string) ?? 'Could not open the saved file.');
				break;
			case 'VELOCE_SETTINGS':
				if (msg.settings) settings.set(msg.settings as VeloceSettings);
				break;
		}
	}

	connect() {
		if (!hasChrome) return;
		chrome.storage.session.get('veloce_repeat_download', ({ veloce_repeat_download: request }) => {
			if (request?.notificationId && request?.fileName && Date.now() - request.payload.queuedAt < 600_000) {
				repeatDownload.set({ notificationId: request.notificationId, fileName: request.fileName });
			}
		});

		if (!this.listening) {
			chrome.runtime.onMessage.addListener((msg) => {
				this.handleRuntimeMessage(msg);
			});
			this.listening = true;
		}

		try {
			this.keepalivePort?.disconnect();
			this.keepalivePort = chrome.runtime.connect({ name: 'veloce-popup' });
		} catch {
			/* ignore */
		}

		chrome.storage.local.get(['veloce_intercept', 'veloce_base_dir', 'veloce_connected'], (r) => {
			interceptEnabled.set(r.veloce_intercept !== false);
			if (r.veloce_base_dir) selectedDirectory.set(r.veloce_base_dir);
			isConnected.set(!!r.veloce_connected);
		});

		const downloadRevision = this.downloadRevision;
		const groupRevision = this.groupRevision;
		void chromeSend<{ connected: boolean; downloads: Record<string, DownloadItem>; selectedDirectory: string | null; settings: VeloceSettings | null; groups?: EpisodeGroup[] }>({
			type: 'VELOCE_CONNECT'
		}).then((state) => {
			isConnected.set(!!state?.connected);
			if (state?.selectedDirectory) selectedDirectory.set(state.selectedDirectory);
			if (state?.downloads && downloadRevision === this.downloadRevision) {
				replaceDownloads(state.downloads);
			}
			if (state?.groups && groupRevision === this.groupRevision) episodeGroups.set(state.groups);
			if (state?.settings) settings.set(state.settings);
		}).catch(() => {
			isConnected.set(false);
		});
	}

	sendDownloadRequest(
		url: string,
		fileName: string,
		baseDirectory?: string,
		threads: number = 8,
		playlist: boolean = false
	) {
		return chromeSend<{ ok: boolean }>({ type: 'VELOCE_NEW_DOWNLOAD', payload: { url, fileName, baseDirectory, threads, playlist } });
	}

	pauseDownload(id: string) {
		downloadActionError.set(null);
		void chromeSend<{ ok: boolean }>({ type: 'VELOCE_CONTROL', action: 'PAUSE_DOWNLOAD', downloadId: id })
			.then((response) => {
				if (!response?.ok) throw new Error();
			})
			.catch(() => downloadActionError.set('Could not pause the download. Check the coordinator connection.'));
	}
	resumeDownload(id: string) {
		downloadActionError.set(null);
		void chromeSend<{ ok: boolean }>({ type: 'VELOCE_CONTROL', action: 'RESUME_DOWNLOAD', downloadId: id })
			.then((response) => {
				if (!response?.ok) throw new Error();
			})
			.catch(() => downloadActionError.set('Could not resume this download. Check the connection and whether another episode batch is being prepared.'));
	}
	cancelDownload(id: string) {
		void chromeSend({ type: 'VELOCE_CONTROL', action: 'CANCEL_DOWNLOAD', downloadId: id });
	}
	removeDownload(id: string) {
		downloadActionError.set(null);
		void chromeSend<{ ok: boolean }>({ type: 'VELOCE_CONTROL', action: 'REMOVE_DOWNLOAD', downloadId: id })
			.then((response) => {
				if (!response?.ok) throw new Error();
			})
			.catch(() => downloadActionError.set('Could not remove the item. Check the coordinator connection and try again.'));
	}
	openFile(id: string) {
		downloadActionError.set(null);
		void chromeSend({ type: 'VELOCE_CONTROL', action: 'OPEN_FILE', downloadId: id });
	}
	revealFile(id: string) {
		downloadActionError.set(null);
		void chromeSend({ type: 'VELOCE_CONTROL', action: 'REVEAL_FILE', downloadId: id });
	}

	playlistTracks(id: string) {
		return chromeSend<PlaylistTrack[] | null>({ type: 'VELOCE_PLAYLIST_TRACKS', downloadId: id });
	}

	openPlaylistTrack(id: string, index: number) {
		downloadActionError.set(null);
		void chromeSend({ type: 'VELOCE_OPEN_PLAYLIST_TRACK', downloadId: id, index });
	}

	requestDirectoryPicker() {
		void chromeSend({ type: 'VELOCE_DIRECTORY_PICKER' });
	}

	setInterceptEnabled(enabled: boolean) {
		interceptEnabled.set(enabled);
		if (hasChrome) chrome.storage.local.set({ veloce_intercept: enabled });
	}

	updateSettings(patch: Partial<VeloceSettings>) {
		void chromeSend({ type: 'VELOCE_SET_SETTINGS', payload: patch });
	}
}

export function answerRepeatDownload(notificationId: string, confirm: boolean) {
	repeatDownload.set(null);
	void chromeSend({ type: 'VELOCE_ANSWER_REPEAT', notificationId, confirm }).catch(() => {});
}

export const wsClient = new VeloceWebSocketClient();
