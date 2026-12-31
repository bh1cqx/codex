//! Shared cross-process ownership for local thread writers and rollout publication.
//! Opening a thread lock file uses a bounded wait for home coordination. Cleanup
//! removes the file only if it can acquire exclusive coordination immediately.

use std::fs;
use std::fs::File;
use std::fs::OpenOptions;
use std::io;
use std::io::Read;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use codex_protocol::ThreadId;
use tracing::warn;

const WRITER_LOCK_DIR: &str = "thread-writer-locks";
const COORDINATION_LOCK_FILE: &str = ".coordination.lock";

/// Coordinates writer ownership within one Codex home.
pub struct WriterLockCoordinator {
    directory: PathBuf,
    cleanup_attempted: AtomicBool,
}

/// Keeps a thread owned until all file work has finished.
pub struct WriterLockGuard {
    coordinator: Arc<WriterLockCoordinator>,
    path: PathBuf,
    // Drop this before the ownership lock, including when cleanup cannot take coordination.
    turn_tracking: Mutex<Option<File>>,
    file: Option<File>,
}

impl WriterLockCoordinator {
    /// Uses the same lock namespace as existing local thread-store writers.
    pub fn new(codex_home: &Path) -> Self {
        Self {
            directory: codex_home.join(WRITER_LOCK_DIR),
            cleanup_attempted: AtomicBool::new(false),
        }
    }

    /// Location of the ownership file for a saved thread.
    pub fn lock_path(&self, thread_id: ThreadId) -> PathBuf {
        self.directory.join(format!("{thread_id}.lock"))
    }

    /// Acquires exclusive writer ownership, returning `WouldBlock` for an active writer.
    pub fn acquire(self: &Arc<Self>, thread_id: ThreadId) -> io::Result<WriterLockGuard> {
        let file = self.open_coordination()?;
        // Never queue a directory sweep behind another writer. Removal remains exclusive.
        let have_exclusive = !self.cleanup_attempted.swap(true, Ordering::Relaxed)
            && match file.try_lock() {
                Ok(()) => true,
                Err(fs::TryLockError::WouldBlock) => false,
                Err(fs::TryLockError::Error(err)) => return Err(err),
            };
        if have_exclusive {
            if let Err(err) = self.remove_stale_thread_locks() {
                warn!("failed to clean up stale thread writer locks: {err}");
            }
        } else {
            Self::wait_for_coordination(|| file.try_lock_shared())?;
        }
        self.acquire_thread_lock(thread_id, file)
    }

    /// A scan can retry later. Skip busy writers and avoid waiting for home coordination
    /// or sweeping stale locks for each repair candidate.
    pub(crate) fn try_acquire_for_repair(
        self: &Arc<Self>,
        thread_id: ThreadId,
    ) -> io::Result<WriterLockGuard> {
        let file = self.open_coordination()?;
        file.try_lock_shared()?;
        self.acquire_thread_lock(thread_id, file)
    }

    fn acquire_thread_lock(
        self: &Arc<Self>,
        thread_id: ThreadId,
        _coordination_lock: File,
    ) -> io::Result<WriterLockGuard> {
        let path = self.lock_path(thread_id);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|err| {
                io::Error::other(format!(
                    "failed to open thread writer lock {}: {err}",
                    path.display()
                ))
            })?;

        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    format!("thread {thread_id} already has an active writer"),
                ));
            }
            Err(std::fs::TryLockError::Error(err)) => {
                return Err(io::Error::other(format!(
                    "failed to acquire thread writer lock {}: {err}",
                    path.display()
                )));
            }
        }

        // A held marker distinguishes a writer reporting turn IDs from an older owner.
        let turn_tracking = (|| -> io::Result<File> {
            let marker = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path.with_extension("tracked"))?;
            for extension in ["next-turn", "turn"] {
                if let Err(err) = fs::remove_file(path.with_extension(extension))
                    && err.kind() != io::ErrorKind::NotFound
                {
                    return Err(err);
                }
            }
            marker.try_lock()?;
            Ok(marker)
        })()
        .inspect_err(|err| warn!("could not track turns for {thread_id}: {err}"))
        .ok();
        Ok(WriterLockGuard {
            coordinator: Arc::clone(self),
            path,
            turn_tracking: Mutex::new(turn_tracking),
            file: Some(file),
        })
    }

    /// Holds coordination through publication after probing that the thread is idle.
    /// Every writer takes coordination before opening its thread lock, so the probe
    /// itself can be released. Encoding and verification must finish before this call.
    pub(crate) fn try_acquire_for_publication(
        &self,
        thread_id: ThreadId,
    ) -> io::Result<Option<File>> {
        let coordination_lock = self.lock_coordination()?;
        let path = self.lock_path(thread_id);
        Ok((!Self::is_locked(&path)?).then_some(coordination_lock))
    }

    /// Checks the kernel lock under coordination so the probe cannot deny a concurrent writer.
    pub fn writer_is_available(&self, thread_id: ThreadId) -> io::Result<bool> {
        Ok(self.try_acquire_for_publication(thread_id)?.is_some())
    }

    /// Report a confirmed writer without waiting for coordination with other threads.
    pub fn writer_is_busy(&self, thread_id: ThreadId) -> io::Result<bool> {
        let path = self.lock_path(thread_id);
        if !path.try_exists()? {
            return Ok(false);
        }
        let coordination = self.open_coordination()?;
        match coordination.try_lock() {
            Ok(()) => Self::is_locked(&path),
            Err(fs::TryLockError::WouldBlock) => Ok(false),
            Err(fs::TryLockError::Error(err)) => Err(err),
        }
    }

    /// Checks whether the newest unfinished turn in a saved snapshot could belong to its writer.
    pub fn writer_may_own_turn(&self, thread_id: ThreadId, turn_id: &str) -> io::Result<bool> {
        let path = self.lock_path(thread_id);
        if !path.try_exists()? {
            return Ok(false);
        }
        let coordination = self.open_coordination()?;
        let can_probe_owner = match coordination.try_lock() {
            Ok(()) => true,
            Err(fs::TryLockError::WouldBlock) => false,
            Err(fs::TryLockError::Error(err)) => return Err(err),
        };
        if !Self::is_locked(&path.with_extension("tracked"))? {
            // Probing the primary lock during acquisition could reject a legacy writer.
            return Ok(!can_probe_owner || Self::is_locked(&path)?);
        }
        let file = match File::open(path.with_extension("turn")) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(err),
        };
        let mut saved = Vec::new();
        file.take(turn_id.len() as u64 + 1)
            .read_to_end(&mut saved)?;
        Ok(saved == turn_id.as_bytes())
    }

    fn is_locked(path: &Path) -> io::Result<bool> {
        match File::open(path) {
            Ok(file) => match file.try_lock_shared() {
                Ok(()) => Ok(false),
                Err(std::fs::TryLockError::WouldBlock) => Ok(true),
                Err(std::fs::TryLockError::Error(err)) => Err(err),
            },
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(err) => Err(err),
        }
    }

    fn open_coordination(&self) -> io::Result<File> {
        fs::create_dir_all(&self.directory)?;
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.directory.join(COORDINATION_LOCK_FILE))
    }

    fn lock_coordination(&self) -> io::Result<File> {
        let file = self.open_coordination()?;
        Self::wait_for_coordination(|| file.try_lock())?;
        Ok(file)
    }

    fn wait_for_coordination(
        try_lock: impl Fn() -> Result<(), fs::TryLockError>,
    ) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(/*secs*/ 30);
        loop {
            match try_lock() {
                Ok(()) => return Ok(()),
                Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(/*millis*/ 50));
                }
                Err(fs::TryLockError::WouldBlock) => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "timed out waiting for the thread writer coordination lock; another Codex process may be suspended on this or another host",
                    ));
                }
                Err(fs::TryLockError::Error(err)) => return Err(err),
            }
        }
    }

    fn remove_stale_thread_locks(&self) -> io::Result<()> {
        for entry in fs::read_dir(&self.directory)? {
            let entry = entry?;
            let Some(file_name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(thread_id) = file_name
                .strip_suffix(".lock")
                .or_else(|| file_name.strip_suffix(".tracked"))
            else {
                continue;
            };
            if ThreadId::from_string(thread_id).is_err() {
                continue;
            }

            let path = entry.path();
            let file = match OpenOptions::new().read(true).write(true).open(&path) {
                Ok(file) => file,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => {
                    warn!(
                        "failed to inspect thread writer lock {}: {err}",
                        path.display()
                    );
                    continue;
                }
            };
            match file.try_lock_shared() {
                Ok(()) => {
                    drop(file);
                    if path.extension().is_some_and(|ext| ext == "tracked") {
                        remove_lock_file(&path.with_extension("next-turn"));
                        remove_lock_file(&path.with_extension("turn"));
                    }
                    remove_lock_file(&path);
                }
                Err(std::fs::TryLockError::WouldBlock) => {}
                Err(std::fs::TryLockError::Error(err)) => {
                    warn!(
                        "failed to inspect thread writer lock {}: {err}",
                        path.display()
                    );
                }
            }
        }
        Ok(())
    }
}

fn remove_lock_file(path: &Path) {
    if let Err(err) = fs::remove_file(path)
        && err.kind() != io::ErrorKind::NotFound
    {
        warn!(
            "failed to remove thread writer lock {}: {err}",
            path.display()
        );
    }
}

impl WriterLockGuard {
    pub(crate) fn record_turn_start(&self, turn_id: &str) {
        let mut tracking = self
            .turn_tracking
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if tracking.is_none() {
            return;
        }
        let result = (|| -> io::Result<()> {
            let next = self.path.with_extension("next-turn");
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&next)?;
            file.write_all(turn_id.as_bytes())?;
            drop(file);
            fs::rename(next, self.path.with_extension("turn"))
        })();
        if let Err(err) = result {
            warn!(
                "could not publish the current turn for {}: {err}",
                self.path.display()
            );
            tracking.take();
        }
    }
}

impl Drop for WriterLockGuard {
    fn drop(&mut self) {
        let coordination_lock = match self.coordinator.open_coordination() {
            Ok(lock) => lock,
            Err(err) => {
                warn!("failed to coordinate thread writer lock cleanup: {err}");
                return;
            }
        };

        match coordination_lock.try_lock() {
            Ok(()) => {}
            // Leave the file for the next writer. Dropping the guard still closes it.
            Err(fs::TryLockError::WouldBlock) => return,
            Err(fs::TryLockError::Error(err)) => {
                warn!("failed to coordinate thread writer lock cleanup: {err}");
                return;
            }
        }

        // Close the writer lock before deleting it so cleanup works on Windows too.
        self.turn_tracking
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        drop(self.file.take());
        remove_lock_file(&self.path.with_extension("next-turn"));
        remove_lock_file(&self.path.with_extension("turn"));
        remove_lock_file(&self.path.with_extension("tracked"));
        remove_lock_file(&self.path);
        drop(coordination_lock);
    }
}

#[cfg(test)]
#[path = "writer_lock_tests.rs"]
mod tests;
