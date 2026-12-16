use std::collections::VecDeque;
use std::sync::Mutex;
use tokio::sync::Notify;

const MAX_MESSAGES: usize = 128;
const MAX_BUFFERED_BYTES: usize = 16 * 1024 * 1024;

struct Frame {
    text: String,
    progress_key: Option<String>,
}

#[derive(Default)]
struct Pending {
    frames: VecDeque<Frame>,
    bytes: usize,
    closed: bool,
}

/// Bounded per-client buffer. A client that cannot keep up with state changes
/// reconnects and receives a fresh snapshot.
#[derive(Default)]
pub(crate) struct Outbox {
    pending: Mutex<Pending>,
    ready: Notify,
    closed: Notify,
}

impl Outbox {
    pub fn send(&self, text: String) -> bool {
        self.enqueue(text, None)
    }

    pub fn progress(&self, key: &str, text: String) -> bool {
        self.enqueue(text, Some(key))
    }

    fn enqueue(&self, text: String, progress_key: Option<&str>) -> bool {
        let mut pending = self.pending.lock().unwrap();
        if pending.closed {
            return false;
        }

        if let Some(key) = progress_key {
            // Coalesce within the current run of progress, preserving state-event order.
            let existing = pending
                .frames
                .iter()
                .rev()
                .take_while(|frame| frame.progress_key.is_some())
                .position(|frame| frame.progress_key.as_deref() == Some(key));
            if let Some(offset) = existing {
                let index = pending.frames.len() - 1 - offset;
                let bytes = pending.bytes - pending.frames[index].text.len() + text.len();
                if bytes <= MAX_BUFFERED_BYTES {
                    pending.frames[index].text = text;
                    pending.bytes = bytes;
                }
                return true;
            }
        }

        let would_overflow = |pending: &Pending| {
            pending.frames.len() >= MAX_MESSAGES
                || (!pending.frames.is_empty() && pending.bytes + text.len() > MAX_BUFFERED_BYTES)
        };
        if would_overflow(&pending) {
            if progress_key.is_some() {
                return true;
            }
            pending.frames.retain(|frame| frame.progress_key.is_none());
            pending.bytes = pending.frames.iter().map(|frame| frame.text.len()).sum();
            if would_overflow(&pending) {
                pending.closed = true;
                pending.frames.clear();
                pending.bytes = 0;
                self.closed.notify_one();
                return false;
            }
        }
        pending.bytes += text.len();
        pending.frames.push_back(Frame {
            text,
            progress_key: progress_key.map(str::to_owned),
        });
        self.ready.notify_one();
        true
    }

    fn pop(&self) -> Option<String> {
        let mut pending = self.pending.lock().unwrap();
        let frame = pending.frames.pop_front()?;
        pending.bytes -= frame.text.len();
        Some(frame.text)
    }

    pub async fn recv(&self) -> String {
        loop {
            if let Some(message) = self.pop() {
                return message;
            }
            self.ready.notified().await;
        }
    }

    pub async fn disconnected(&self) {
        self.closed.notified().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_latest_progress_without_crossing_a_state_change() {
        let outbox = Outbox::default();
        outbox.progress("job", "previous".into());
        outbox.progress("job", "latest".into());
        outbox.send("paused".into());
        outbox.progress("job", "resumed".into());
        assert_eq!(outbox.pop().as_deref(), Some("latest"));
        assert_eq!(outbox.pop().as_deref(), Some("paused"));
        assert_eq!(outbox.pop().as_deref(), Some("resumed"));
    }

    #[test]
    fn full_progress_queue_makes_room_for_terminal_events() {
        let outbox = Outbox::default();
        for index in 0..MAX_MESSAGES {
            outbox.progress(&index.to_string(), "progress".into());
        }
        assert!(outbox.send("completed".into()));
        assert_eq!(outbox.pop().as_deref(), Some("completed"));
        assert!(outbox.pop().is_none());
    }

    #[test]
    fn byte_limit_also_bounds_large_frames() {
        let outbox = Outbox::default();
        assert!(outbox.send("x".repeat(MAX_BUFFERED_BYTES)));
        assert!(!outbox.send("next".into()));
    }

    #[test]
    fn closes_instead_of_discarding_individual_reliable_events() {
        let outbox = Outbox::default();
        for _ in 0..MAX_MESSAGES {
            assert!(outbox.send("status".into()));
        }
        assert!(!outbox.send("completed".into()));
        assert!(!outbox.progress("job", "progress".into()));
        assert!(outbox.pop().is_none());
    }
}
