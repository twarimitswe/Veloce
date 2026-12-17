use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Condvar, LazyLock, Mutex,
    },
    time::{Duration, Instant},
};

const MAX_WORKERS: usize = 6;
const WINDOW: Duration = Duration::from_secs(8);
const COOLDOWN: Duration = Duration::from_secs(30);
const RECHECK: Duration = Duration::from_secs(90);
const MIN_GAIN: f64 = 1.1;

struct Concurrency {
    limit: usize,
    bytes: u64,
    since: Option<Duration>,
    trial: Option<(usize, f64)>,
    hold_until: Duration,
    decrease_after: Duration,
    lower_after: Duration,
}

impl Concurrency {
    const fn new() -> Self {
        Self {
            limit: 1,
            bytes: 0,
            since: None,
            trial: None,
            hold_until: Duration::ZERO,
            decrease_after: Duration::ZERO,
            lower_after: RECHECK,
        }
    }

    fn reset_window(&mut self) {
        self.bytes = 0;
        self.since = None;
    }

    fn observe(&mut self, now: Duration, bytes: u64, active: usize, waiting: bool) {
        if active != self.limit || (!waiting && self.trial.is_none()) {
            self.reset_window();
            return;
        }
        if self.trial.is_none() && now < self.hold_until {
            return;
        }
        let Some(since) = self.since else {
            self.since = Some(now);
            return;
        };
        self.bytes += bytes;
        let elapsed = now - since;
        if elapsed < WINDOW {
            return;
        }
        let speed = self.bytes as f64 / elapsed.as_secs_f64();
        self.reset_window();
        if let Some((previous, baseline)) = self.trial.take() {
            let threshold = if self.limit < previous {
                0.95
            } else {
                MIN_GAIN
            };
            if speed < baseline * threshold {
                self.limit = previous;
                self.hold_until = now + COOLDOWN;
            }
        } else if speed > 0.0 {
            if self.limit > 1 && now >= self.lower_after {
                self.trial = Some((self.limit, speed));
                self.limit -= 1;
                self.lower_after = now + RECHECK;
            } else if self.limit < MAX_WORKERS {
                self.trial = Some((self.limit, speed));
                self.limit += 1;
            }
        }
    }

    fn throttle(&mut self, now: Duration) {
        if now >= self.decrease_after {
            self.limit = (self.limit / 2).max(1);
            self.decrease_after = now + WINDOW;
        }
        self.trial = None;
        self.hold_until = now + COOLDOWN;
        self.reset_window();
    }

    fn idle(&mut self) {
        if let Some((previous, _)) = self.trial.take() {
            self.limit = previous;
        }
        self.reset_window();
    }
}

struct Pool {
    tuning: Concurrency,
    active: usize,
    ticket: u64,
    waiting: VecDeque<u64>,
}

static POOL: Mutex<Pool> = Mutex::new(Pool {
    tuning: Concurrency::new(),
    active: 0,
    ticket: 0,
    waiting: VecDeque::new(),
});
static WAKE: Condvar = Condvar::new();
static CLOCK: LazyLock<Instant> = LazyLock::new(Instant::now);

pub(crate) struct StreamWorker(());

impl Drop for StreamWorker {
    fn drop(&mut self) {
        let mut pool = POOL.lock().unwrap();
        pool.active -= 1;
        if pool.active == 0 && pool.waiting.is_empty() {
            pool.tuning.idle();
        }
        WAKE.notify_all();
    }
}

pub(crate) fn acquire(cancel: &AtomicBool) -> Result<StreamWorker, String> {
    let mut pool = POOL.lock().unwrap();
    let ticket = pool.ticket;
    pool.ticket = pool.ticket.wrapping_add(1);
    pool.waiting.push_back(ticket);
    loop {
        if cancel.load(Ordering::Relaxed) {
            pool.waiting.retain(|entry| *entry != ticket);
            WAKE.notify_all();
            return Err("cancelled".into());
        }
        if pool.active < pool.tuning.limit && pool.waiting.front() == Some(&ticket) {
            pool.waiting.pop_front();
            pool.active += 1;
            WAKE.notify_all();
            return Ok(StreamWorker(()));
        }
        (pool, _) = WAKE.wait_timeout(pool, Duration::from_millis(80)).unwrap();
    }
}

pub(crate) fn record_bytes(bytes: u64) {
    let mut pool = POOL.lock().unwrap();
    let old = pool.tuning.limit;
    let active = pool.active;
    let waiting = !pool.waiting.is_empty();
    pool.tuning.observe(CLOCK.elapsed(), bytes, active, waiting);
    let limit = pool.tuning.limit;
    if limit != old {
        log::info!("HLS workers: {old} → {limit} after measuring throughput");
        if limit > old {
            WAKE.notify_all();
        }
    }
}

pub(crate) fn record_message(line: &str) {
    if ["HTTP Error 429", "HTTP Error 503", "HTTP 429", "HTTP 503"]
        .iter()
        .any(|signal| line.contains(signal))
    {
        let mut pool = POOL.lock().unwrap();
        let old = pool.tuning.limit;
        pool.tuning.throttle(CLOCK.elapsed());
        if pool.tuning.limit != old {
            log::info!(
                "HLS workers: {old} → {} after server throttling",
                pool.tuning.limit
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measure(tuning: &mut Concurrency, at: u64, workers: usize, bytes: u64) -> usize {
        tuning.observe(Duration::from_secs(at), 0, workers, true);
        tuning.observe(Duration::from_secs(at + 8), bytes, workers, true);
        tuning.limit
    }

    #[test]
    fn keeps_faster_limits_rejects_a_plateau_and_rechecks_fewer_workers() {
        let mut tuning = Concurrency::new();
        assert_eq!(measure(&mut tuning, 0, 1, 800), 2);
        assert_eq!(measure(&mut tuning, 9, 2, 1400), 2);
        assert_eq!(measure(&mut tuning, 18, 2, 1400), 3);
        assert_eq!(measure(&mut tuning, 27, 3, 1450), 2);
        assert_eq!(measure(&mut tuning, 36, 2, 2000), 2);
        assert_eq!(measure(&mut tuning, 90, 2, 1400), 1);
        assert_eq!(measure(&mut tuning, 99, 1, 1380), 1);
        assert_eq!(measure(&mut tuning, 108, 1, 1380), 2);
        tuning.throttle(Duration::from_secs(117));
        assert_eq!(tuning.limit, 1);
        assert_eq!(measure(&mut tuning, 118, 1, 1400), 1);
        assert_eq!(measure(&mut tuning, 148, 1, 1400), 2);
        tuning.idle();
        assert_eq!(tuning.limit, 1);
    }
}
