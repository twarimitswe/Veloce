//! Batched positioned writes for Linux. The kernel sleeps between submissions.

#![cfg(target_os = "linux")]

use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, RawFd};

use io_uring::{opcode, types, IoUring};

const BATCH_SIZE: usize = 8;

struct PendingWrite {
    offset: u64,
    data: Vec<u8>,
}

/// Each download worker owns a ring and keeps its buffers alive until completion.
pub struct IoUringEngine {
    ring: IoUring,
    fd: RawFd,
    pending: Vec<PendingWrite>,
}

impl Drop for IoUringEngine {
    fn drop(&mut self) {
        let _ = self.flush();
    }
}

impl IoUringEngine {
    pub fn try_new(file: &File, entries: u32) -> io::Result<Option<Self>> {
        let Ok(ring) = IoUring::new(entries.max(BATCH_SIZE as u32)) else {
            return Ok(None);
        };
        Ok(Some(Self {
            ring,
            fd: file.as_raw_fd(),
            pending: Vec::with_capacity(BATCH_SIZE),
        }))
    }

    pub fn write_at(&mut self, offset: u64, data: &[u8]) -> io::Result<()> {
        self.write_at_owned(offset, data.to_vec())
    }

    pub fn write_at_owned(&mut self, offset: u64, data: Vec<u8>) -> io::Result<()> {
        self.pending.push(PendingWrite { offset, data });
        if self.pending.len() == BATCH_SIZE {
            self.flush()?;
        }
        Ok(())
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    pub fn flush(&mut self) -> io::Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }

        {
            let mut submissions = self.ring.submission();
            for (index, write) in self.pending.iter().enumerate() {
                let entry = opcode::Write::new(
                    types::Fd(self.fd),
                    write.data.as_ptr(),
                    write.data.len() as u32,
                )
                .offset(write.offset)
                .build()
                .user_data(index as u64);

                // The ring has room for a full batch. The buffers outlive the CQEs.
                unsafe { submissions.push(&entry) }
                    .map_err(|_| io::Error::new(io::ErrorKind::WouldBlock, "submission queue full"))?;
            }
        }

        let expected = self.pending.len();
        loop {
            match self.ring.submit_and_wait(expected) {
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                result => {
                    result?;
                    break;
                }
            }
        }

        let mut completions = self.ring.completion();
        let mut result = Ok(());
        for completion in completions.by_ref().take(expected) {
            let write = &self.pending[completion.user_data() as usize];
            let written = completion.result();
            if written < 0 {
                result = Err(io::Error::from_raw_os_error(-written));
            } else if written as usize != write.data.len() {
                result = Err(io::Error::new(io::ErrorKind::WriteZero, "short positioned write"));
            }
        }
        self.pending.clear();
        result
    }
}
