//! AIMD-style adaptive concurrency controller.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use tokio::sync::Notify;
use tokio::time::{Duration, Instant};

pub const MAX_AUTO_BACKOFF: Duration = Duration::from_secs(120);

#[derive(Default)]
pub struct ServerBackoff {
    state: Mutex<Option<(Instant, bool)>>,
    changed: Notify,
}

impl ServerBackoff {
    pub fn defer(&self, delay: Duration) -> bool {
        let mut state = self.state.lock().unwrap();
        let (previous, stopped) = state.unwrap_or((Instant::now(), false));
        let stop = stopped || delay > MAX_AUTO_BACKOFF;
        *state = Some((previous.max(Instant::now() + delay.min(MAX_AUTO_BACKOFF)), stop));
        self.changed.notify_waiters();
        !stop
    }

    pub async fn wait(&self) -> anyhow::Result<()> {
        loop {
            let changed = self.changed.notified();
            let state = *self.state.lock().unwrap();
            match state {
                Some((_, true)) => anyhow::bail!("server requested extended Retry-After"),
                Some((until, false)) if until > Instant::now() => {
                    tokio::select! {
                        _ = changed => {},
                        _ = tokio::time::sleep_until(until) => {},
                    }
                }
                _ => return Ok(()),
            }
        }
    }

    pub fn can_increase(&self) -> bool {
        self.state.lock().unwrap().is_none_or(|(until, stopped)|
            !stopped && Instant::now() >= until + Duration::from_secs(4))
    }
}

#[derive(Debug)]
pub struct AdaptiveController {
    ceiling: usize,
    current: AtomicUsize,
    active: AtomicUsize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    Transient,
    Permanent,
}

impl AdaptiveController {
    pub fn new(ceiling: usize) -> Self {
        let c = ceiling.max(1);
        Self {
            ceiling: c,
            current: AtomicUsize::new(c),
            active: AtomicUsize::new(0),
        }
    }

    pub fn ceiling(&self) -> usize {
        self.ceiling
    }

    pub fn current_limit(&self) -> usize {
        self.current.load(Ordering::Relaxed)
    }

    pub fn active_slots(&self) -> usize {
        self.active.load(Ordering::Relaxed)
    }

    /// Returns `(old, new)` when the limit actually changed.
    pub fn set_limit(&self, new_limit: usize) -> Option<(usize, usize)> {
        let old = self.current.load(Ordering::SeqCst);
        let limit = new_limit.clamp(1, self.ceiling);
        if limit == old {
            return None;
        }
        self.current.store(limit, Ordering::SeqCst);
        Some((old, limit))
    }

    pub fn try_acquire_slot(&self) -> bool {
        loop {
            let a = self.active.load(Ordering::Relaxed);
            let m = self.current.load(Ordering::Relaxed);
            if a >= m {
                return false;
            }
            if self
                .active
                .compare_exchange(a, a + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return true;
            }
        }
    }

    pub fn release_slot(&self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
    }

    /// AIMD increase on piece success. Returns `(old, new)` if raised.
    pub fn on_success(&self) -> Option<(usize, usize)> {
        let m = self.current.load(Ordering::Relaxed);
        if m < self.ceiling {
            if self
                .current
                .compare_exchange(m, m + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Some((m, m + 1));
            }
        }
        None
    }

    /// AIMD decrease on piece failure. Returns `(old, new)` if lowered.
    pub fn on_failure(&self, kind: FailureKind) -> Option<(usize, usize)> {
        match kind {
            FailureKind::Permanent => {
                let old = self.current.swap(1, Ordering::SeqCst);
                if old != 1 {
                    Some((old, 1))
                } else {
                    None
                }
            }
            FailureKind::Transient => {
                let m = self.current.load(Ordering::SeqCst);
                if m > 1 {
                    let nm = std::cmp::max(1, m.saturating_sub(m / 2));
                    if self
                        .current
                        .compare_exchange(m, nm, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                    {
                        return Some((m, nm));
                    }
                }
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ramps_up_on_success() {
        let c = AdaptiveController::new(4);
        c.current.store(2, Ordering::Relaxed);
        assert_eq!(c.on_success(), Some((2, 3)));
        assert_eq!(c.current_limit(), 3);
    }

    #[test]
    fn multiplicative_decrease_on_transient() {
        let c = AdaptiveController::new(8);
        c.current.store(8, Ordering::Relaxed);
        assert_eq!(c.on_failure(FailureKind::Transient), Some((8, 4)));
        assert_eq!(c.current_limit(), 4);
    }

    #[test]
    fn permanent_failure_drops_to_one() {
        let c = AdaptiveController::new(8);
        assert_eq!(c.on_failure(FailureKind::Permanent), Some((8, 1)));
        assert_eq!(c.current_limit(), 1);
    }

    #[test]
    fn slot_acquire_respects_limit() {
        let c = AdaptiveController::new(2);
        c.current.store(1, Ordering::Relaxed);
        assert!(c.try_acquire_slot());
        assert!(!c.try_acquire_slot());
        c.release_slot();
        assert!(c.try_acquire_slot());
    }

    #[test]
    fn set_limit_reports_change() {
        let c = AdaptiveController::new(4);
        assert_eq!(c.set_limit(2), Some((4, 2)));
        assert_eq!(c.set_limit(2), None);
    }

    #[tokio::test(start_paused = true)]
    async fn retry_after_holds_every_worker_and_delays_growth() {
        let backoff = std::sync::Arc::new(ServerBackoff::default());
        assert!(backoff.defer(Duration::from_secs(15)));
        let worker = {
            let backoff = backoff.clone();
            tokio::spawn(async move { backoff.wait().await })
        };
        tokio::time::advance(Duration::from_secs(14)).await;
        assert!(!worker.is_finished());
        tokio::time::advance(Duration::from_secs(1)).await;
        worker.await.unwrap().unwrap();
        assert!(!backoff.can_increase());
        tokio::time::advance(Duration::from_secs(4)).await;
        assert!(backoff.can_increase());
        assert!(!backoff.defer(Duration::from_secs(300)));
        assert!(backoff.wait().await.is_err());
    }
}
