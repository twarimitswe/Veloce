const MAX_WORKERS = 6;
const WINDOW_MS = 8_000;
const COOLDOWN_MS = 30_000;
const RECHECK_MS = 90_000;
const MIN_GAIN = 1.1;

export const streamThrottled = (line: string) => /\bHTTP(?: Error)? (?:429|503)\b/i.test(line);

export class StreamConcurrency {
	limit = 1;
	private bytes = 0;
	private since: number | undefined;
	private trial: { limit: number; speed: number } | undefined;
	private holdUntil = 0;
	private decreaseAfter = 0;
	private lowerAfter = RECHECK_MS;

	resetWindow() {
		this.bytes = 0;
		this.since = undefined;
	}

	observe(now: number, bytes: number, active: number, waiting: boolean) {
		if (active !== this.limit || (!waiting && !this.trial)) {
			this.resetWindow();
			return;
		}
		if (!this.trial && now < this.holdUntil) return;
		if (this.since === undefined) {
			this.since = now;
			return;
		}
		this.bytes += bytes;
		const elapsed = now - this.since;
		if (elapsed < WINDOW_MS) return;
		const speed = this.bytes / elapsed;
		this.resetWindow();
		if (this.trial) {
			const fewer = this.limit < this.trial.limit;
			if (speed < this.trial.speed * (fewer ? 0.95 : MIN_GAIN)) {
				this.limit = this.trial.limit;
				this.holdUntil = now + COOLDOWN_MS;
			}
			this.trial = undefined;
		} else if (speed > 0) {
			if (this.limit > 1 && now >= this.lowerAfter) {
				this.trial = { limit: this.limit, speed };
				this.limit--;
				this.lowerAfter = now + RECHECK_MS;
			} else if (this.limit < MAX_WORKERS) {
				this.trial = { limit: this.limit, speed };
				this.limit++;
			}
		}
	}

	throttle(now: number) {
		if (now >= this.decreaseAfter) {
			this.limit = Math.max(1, Math.floor(this.limit / 2));
			this.decreaseAfter = now + WINDOW_MS;
		}
		this.trial = undefined;
		this.holdUntil = now + COOLDOWN_MS;
		this.resetWindow();
	}

	idle() {
		if (this.trial) this.limit = this.trial.limit;
		this.trial = undefined;
		this.resetWindow();
	}
}

const controller = new StreamConcurrency();
let active = 0;
let clockStart: number | undefined;
const waiters: Array<() => void> = [];

function elapsed() {
	const now = performance.now();
	return now - (clockStart ??= now);
}

function pump() {
	while (active < controller.limit && waiters.length) waiters.shift()!();
}

export function acquireStreamWorker(signal: AbortSignal): Promise<() => void> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const start = () => {
			signal.removeEventListener('abort', cancel);
			active++;
			resolve(() => {
				active--;
				if (!active && !waiters.length) controller.idle();
				pump();
			});
		};
		const cancel = () => {
			waiters.splice(waiters.indexOf(start), 1);
			reject(signal.reason);
		};
		signal.addEventListener('abort', cancel, { once: true });
		waiters.push(start);
		pump();
	});
}

export function recordStreamBytes(bytes: number) {
	const previous = controller.limit;
	controller.observe(elapsed(), bytes, active, waiters.length > 0);
	if (controller.limit !== previous) console.info(`[Veloce] HLS workers: ${previous} → ${controller.limit} after measuring throughput`);
	pump();
}

export function backOffStreamWorkers() {
	const previous = controller.limit;
	controller.throttle(elapsed());
	if (controller.limit !== previous) console.info(`[Veloce] HLS workers: ${previous} → ${controller.limit} after server throttling`);
}
