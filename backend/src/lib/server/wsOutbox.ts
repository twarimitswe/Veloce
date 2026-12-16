import { WebSocket } from 'ws';

const PROGRESS_BACKLOG = 256 * 1024;
const MAX_PENDING_PROGRESS = 128;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

type Socket = Pick<WebSocket, 'readyState' | 'bufferedAmount' | 'send' | 'terminate'>;

export class WebSocketOutbox {
	private pending = new Map<string, string>();
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(private socket: Socket) {}

	send(message: string, key?: string, progress = false) {
		if (this.socket.readyState !== WebSocket.OPEN) return;

		if (progress && key !== undefined) {
			if (this.socket.bufferedAmount < PROGRESS_BACKLOG && !this.pending.size) {
				this.socket.send(message);
				return;
			}
			if (!this.pending.has(key) && this.pending.size >= MAX_PENDING_PROGRESS) return;
			this.pending.set(key, message);
			this.scheduleFlush();
			return;
		}

		// Do not emit buffered progress for a job after its state has changed.
		if (key !== undefined) this.pending.delete(key);
		if (this.socket.bufferedAmount && this.socket.bufferedAmount + Buffer.byteLength(message) > MAX_BUFFERED_BYTES) {
			this.clearProgress();
			this.socket.terminate();
			return;
		}
		this.socket.send(message);
	}

	clearProgress() {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.pending.clear();
	}

	private scheduleFlush() {
		this.timer ??= setTimeout(() => {
			this.timer = undefined;
			if (this.socket.readyState !== WebSocket.OPEN) {
				this.clearProgress();
				return;
			}
			for (const [key, message] of this.pending) {
				if (this.socket.bufferedAmount >= PROGRESS_BACKLOG) break;
				this.pending.delete(key);
				this.socket.send(message);
			}
			if (this.pending.size) this.scheduleFlush();
		}, 50);
		this.timer.unref();
	}
}
