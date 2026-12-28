//! On-demand host process accounting shared by browser connections.

use serde::Deserialize;
use serde::Serialize;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Sort {
    #[default]
    Cpu,
    Memory,
    Network,
    Disk,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    pid: u32,
    name: String,
    cpu_percent: Option<f64>,
    memory_bytes: Option<u64>,
    network_rx_bytes_per_sec: Option<f64>,
    network_tx_bytes_per_sec: Option<f64>,
    network_partial: bool,
    disk_read_bytes_per_sec: Option<f64>,
    disk_write_bytes_per_sec: Option<f64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    supported: bool,
    sampled_at_ms: u64,
    warming_up: bool,
    process_count: usize,
    matched_count: usize,
    network_scope: Option<&'static str>,
    rows: Vec<Row>,
}

fn timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Default)]
pub(super) struct Processes {
    #[cfg(target_os = "linux")]
    sampler: std::sync::Arc<tokio::sync::Mutex<linux::Sampler>>,
}

impl Processes {
    pub(super) async fn snapshot(&self, sort: Sort, query: String) -> anyhow::Result<Snapshot> {
        #[cfg(target_os = "linux")]
        {
            let mut sampler = self.sampler.clone().lock_owned().await;
            let sample = if let Some(cached) = sampler.cached() {
                cached
            } else {
                // The worker retains the lock if the requesting browser disconnects.
                tokio::task::spawn_blocking(move || sampler.collect()).await??
            };
            Ok(sample.rank(sort, &query))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (sort, query);
            Ok(Snapshot {
                sampled_at_ms: timestamp_ms(),
                ..Default::default()
            })
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::super::process_network::ProcessNetwork;
    use super::*;
    use rustix::fs::Mode;
    use rustix::fs::OFlags;
    use rustix::fs::openat;
    use std::collections::HashMap;
    use std::fs;
    use std::fs::File;
    use std::io;
    use std::io::Read;
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;
    use std::time::Instant;

    const CACHE_TIME: Duration = Duration::from_secs(3);
    const MAX_INTERVAL: Duration = Duration::from_secs(15);
    const ROW_LIMIT: usize = 20;

    #[derive(Clone, Copy)]
    struct Time {
        instant: Instant,
        ms: u64,
    }

    impl Time {
        fn now() -> Self {
            Self {
                instant: Instant::now(),
                ms: timestamp_ms(),
            }
        }

        fn since(self, older: Self) -> Option<Duration> {
            // CLOCK_MONOTONIC may stop during suspend.
            let wall = Duration::from_millis(self.ms.checked_sub(older.ms)?);
            let elapsed = self.instant.checked_duration_since(older.instant)?;
            (wall <= MAX_INTERVAL && elapsed <= MAX_INTERVAL).then_some(elapsed)
        }
    }

    #[derive(Clone, Copy, Default)]
    struct Counters {
        user_ticks: Option<u64>,
        system_ticks: Option<u64>,
        read_bytes: Option<u64>,
        write_bytes: Option<u64>,
    }

    type Key = (u32, u64);

    struct Process {
        key: Key,
        name: String,
        memory_bytes: Option<u64>,
        counters: Counters,
    }

    fn parse_stat(pid: u32, stat: &[u8], page_size: Option<u64>) -> Option<Process> {
        let open = stat.iter().position(|b| *b == b'(')?;
        let close = stat.iter().rposition(|b| *b == b')')?;
        let name = String::from_utf8_lossy(stat.get(open + 1..close)?).into_owned();
        let mut fields = std::str::from_utf8(stat.get(close + 1..)?)
            .ok()?
            .split_ascii_whitespace();
        // Fields 14, 15, 22 and 24 in proc_pid_stat(5). The suffix starts at field 3.
        let user_ticks = fields.nth(11)?.parse().ok();
        let system_ticks = fields.next()?.parse().ok();
        let start_ticks = fields.nth(6)?.parse().ok()?;
        let resident_pages = fields.nth(1)?.parse::<u64>().ok();
        Some(Process {
            key: (pid, start_ticks),
            name,
            memory_bytes: resident_pages
                .zip(page_size)
                .and_then(|(n, size)| n.checked_mul(size)),
            counters: Counters {
                user_ticks,
                system_ticks,
                ..Default::default()
            },
        })
    }

    fn read_at(dir: &File, name: &str, buf: &mut Vec<u8>) -> io::Result<()> {
        buf.clear();
        let file = openat(dir, name, OFlags::RDONLY | OFlags::CLOEXEC, Mode::empty())?;
        File::from(file).read_to_end(buf)?;
        Ok(())
    }

    fn read_processes(root: &Path, page_size: Option<u64>) -> io::Result<Vec<Process>> {
        let mut processes = Vec::new();
        let mut buf = Vec::new();
        for entry in fs::read_dir(root)?.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            // Both files must refer to the same process even if its PID is recycled.
            let Ok(dir) = File::open(entry.path()) else {
                continue;
            };
            if read_at(&dir, "stat", &mut buf).is_err() {
                continue;
            }
            let Some(mut process) = parse_stat(pid, &buf, page_size) else {
                continue;
            };
            if read_at(&dir, "io", &mut buf).is_ok()
                && let Ok(io) = std::str::from_utf8(&buf)
            {
                for line in io.lines() {
                    if let Some(value) = line.strip_prefix("read_bytes:") {
                        process.counters.read_bytes = value.trim().parse().ok();
                    } else if let Some(value) = line.strip_prefix("write_bytes:") {
                        process.counters.write_bytes = value.trim().parse().ok();
                    }
                }
            }
            processes.push(process);
        }
        Ok(processes)
    }

    fn system_value(name: libc::c_int) -> Option<u64> {
        // sysconf takes no pointers and returns -1 for an unavailable value.
        u64::try_from(unsafe { libc::sysconf(name) })
            .ok()
            .filter(|n| *n > 0)
    }

    fn delta(current: Option<u64>, previous: Option<u64>) -> Option<u64> {
        current?.checked_sub(previous?)
    }

    impl Process {
        fn row(
            self,
            previous: Option<Counters>,
            seconds: Option<f64>,
            ticks: Option<u64>,
            network: Option<(f64, f64, bool)>,
        ) -> Row {
            let now = self.counters;
            let old = previous.unwrap_or_default();
            let rate = |value: Option<u64>| Some(value? as f64 / seconds?);
            let network = network.filter(|&(rx, tx, partial)| !partial || rx > 0.0 || tx > 0.0);
            let network_partial = network.is_some_and(|v| v.2);
            let observed = |value: f64| (!network_partial || value > 0.0).then_some(value);
            let cpu_ticks = delta(now.user_ticks, old.user_ticks)
                .zip(delta(now.system_ticks, old.system_ticks))
                .and_then(|(user, system)| user.checked_add(system));
            Row {
                pid: self.key.0,
                name: self.name,
                memory_bytes: self.memory_bytes,
                cpu_percent: rate(cpu_ticks)
                    .zip(ticks)
                    .map(|(per_sec, hz)| per_sec * 100.0 / hz as f64),
                disk_read_bytes_per_sec: rate(delta(now.read_bytes, old.read_bytes)),
                disk_write_bytes_per_sec: rate(delta(now.write_bytes, old.write_bytes)),
                network_rx_bytes_per_sec: network.and_then(|v| observed(v.0)),
                network_tx_bytes_per_sec: network.and_then(|v| observed(v.1)),
                network_partial,
            }
        }
    }

    impl Row {
        fn value(&self, sort: Sort) -> Option<f64> {
            match sort {
                Sort::Cpu => self.cpu_percent,
                Sort::Memory => self.memory_bytes.map(|v| v as f64),
                Sort::Network if self.network_partial => {
                    let bytes = self.network_rx_bytes_per_sec.unwrap_or_default()
                        + self.network_tx_bytes_per_sec.unwrap_or_default();
                    (bytes > 0.0).then_some(bytes)
                }
                Sort::Network => {
                    Some(self.network_rx_bytes_per_sec? + self.network_tx_bytes_per_sec?)
                }
                Sort::Disk => Some(self.disk_read_bytes_per_sec? + self.disk_write_bytes_per_sec?),
            }
        }
    }

    pub(super) struct Frame {
        rows: Vec<Row>,
        sampled_at_ms: u64,
        warming_up: bool,
        tcp: bool,
    }

    impl Frame {
        pub(super) fn rank(&self, sort: Sort, query: &str) -> Snapshot {
            let query = query.trim().to_lowercase();
            let mut matched_count = 0;
            let mut ranked = Vec::new();
            for row in &self.rows {
                if query.is_empty()
                    || row.name.to_lowercase().contains(&query)
                    || row.pid.to_string().contains(&query)
                {
                    matched_count += 1;
                    if let Some(value) = row.value(sort) {
                        ranked.push((value, row));
                    }
                }
            }
            let by_rank = |(a, left): &(f64, &Row), (b, right): &(f64, &Row)| {
                b.total_cmp(a).then_with(|| left.pid.cmp(&right.pid))
            };
            if ranked.len() > ROW_LIMIT {
                ranked.select_nth_unstable_by(ROW_LIMIT, by_rank);
                ranked.truncate(ROW_LIMIT);
            }
            ranked.sort_unstable_by(by_rank);
            Snapshot {
                supported: true,
                sampled_at_ms: self.sampled_at_ms,
                warming_up: self.warming_up,
                process_count: self.rows.len(),
                matched_count,
                network_scope: self.tcp.then_some("tcp"),
                rows: ranked.into_iter().map(|(_, row)| row.clone()).collect(),
            }
        }
    }

    struct Last {
        started: Time,
        finished: Time,
        counters: HashMap<Key, Counters>,
        frame: Arc<Frame>,
    }

    #[derive(Default)]
    pub(super) struct Sampler {
        last: Option<Last>,
        network: ProcessNetwork,
    }

    impl Sampler {
        pub(super) fn cached(&self) -> Option<Arc<Frame>> {
            let last = self.last.as_ref()?;
            let age = Time::now().since(last.finished)?;
            (age < CACHE_TIME).then(|| last.frame.clone())
        }

        pub(super) fn collect(&mut self) -> io::Result<Arc<Frame>> {
            let started = Time::now();
            let processes = read_processes(Path::new("/proc"), system_value(libc::_SC_PAGESIZE))?;
            let seconds = self
                .last
                .as_ref()
                .and_then(|last| started.since(last.started))
                .filter(|elapsed| !elapsed.is_zero())
                .map(|elapsed| elapsed.as_secs_f64());
            if seconds.is_none() {
                self.network = ProcessNetwork::default();
            }
            let keys: Vec<_> = processes.iter().map(|p| p.key).collect();
            let network = self.network.sample(&keys, started.instant);
            let ticks = system_value(libc::_SC_CLK_TCK);
            let mut counters = HashMap::with_capacity(processes.len());
            let mut rows = Vec::with_capacity(processes.len());
            for process in processes {
                let key = process.key;
                let previous = self
                    .last
                    .as_ref()
                    .and_then(|last| last.counters.get(&key))
                    .copied();
                counters.insert(key, process.counters);
                rows.push(process.row(previous, seconds, ticks, network.get(&key).copied()));
            }
            let frame = Arc::new(Frame {
                rows,
                sampled_at_ms: started.ms,
                warming_up: seconds.is_none(),
                tcp: self.network.supported(),
            });
            self.last = Some(Last {
                started,
                finished: Time::now(),
                counters,
                frame: frame.clone(),
            });
            Ok(frame)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn stat(pid: u32, name: &str, user: u64, system: u64, start: u64, rss: i64) -> String {
            format!(
                "{pid} ({name}) S 1 2 3 4 5 6 7 8 9 10 {user} {system} 100000 200000 20 0 1 0 {start} 4294967296 {rss} 0\n"
            )
        }

        #[test]
        fn proc_files_preserve_names_and_use_resident_pages_and_storage_bytes() {
            let root = tempfile::tempdir().unwrap();
            let dir = root.path().join("51");
            fs::create_dir(&dir).unwrap();
            let name = "Long (worker) ) 7\n印";
            fs::write(dir.join("stat"), stat(51, name, 200, 50, 1234, 3)).unwrap();
            fs::write(dir.join("io"), "rchar: 999999\nwchar: 555555\nread_bytes: 120\nwrite_bytes: 55\ncancelled_write_bytes: 70\n").unwrap();
            let peer = root.path().join("71");
            fs::create_dir(&peer).unwrap();
            fs::write(peer.join("stat"), stat(71, "Private", 0, 0, 999, -1)).unwrap();
            let mut processes = read_processes(root.path(), Some(4096)).unwrap();
            processes.sort_by_key(|p| p.key);
            let p = &processes[0];
            assert_eq!(p.name, name);
            assert_eq!(p.key, (51, 1234));
            assert_eq!(p.memory_bytes, Some(12_288));
            assert_eq!(p.counters.user_ticks, Some(200));
            assert_eq!(p.counters.system_ticks, Some(50));
            assert_eq!(p.counters.read_bytes, Some(120));
            assert_eq!(p.counters.write_bytes, Some(55));
            assert_eq!(processes.len(), 2);
            assert_eq!(processes[1].counters.read_bytes, None);
            assert_eq!(processes[1].memory_bytes, None);
        }

        #[test]
        fn rates_compare_each_counter_on_the_same_process_and_warm_up_after_gaps() {
            let bytes = stat(51, "worker", 320, 80, 1234, 10);
            let process = || {
                let mut p = parse_stat(51, bytes.as_bytes(), Some(4096)).unwrap();
                p.counters.read_bytes = Some(500);
                p.counters.write_bytes = Some(140);
                p
            };
            let old = Counters {
                user_ticks: Some(100),
                system_ticks: Some(50),
                read_bytes: Some(520),
                write_bytes: Some(100),
            };
            let before = HashMap::from([((51, 1234), old)]);
            let row =
                |key, interval| process().row(before.get(&key).copied(), interval, Some(100), None);
            let current = row((51, 1234), Some(2.0));
            assert!(!current.network_partial);
            let partial = process().row(None, Some(2.0), Some(100), Some((0.0, 42.0, true)));
            assert!(partial.network_partial);
            assert_eq!(partial.network_rx_bytes_per_sec, None);
            assert_eq!(partial.network_tx_bytes_per_sec, Some(42.0));
            assert_eq!(partial.value(Sort::Network), Some(42.0));
            assert_eq!(
                serde_json::to_value(partial).unwrap()["networkPartial"],
                true
            );
            let missing = process().row(None, Some(2.0), Some(100), Some((0.0, 0.0, true)));
            assert!(!missing.network_partial);
            assert_eq!(missing.value(Sort::Network), None);
            let idle = process().row(None, Some(2.0), Some(100), Some((0.0, 0.0, false)));
            assert!(!idle.network_partial);
            assert_eq!(idle.value(Sort::Network), Some(0.0));
            assert_eq!(current.cpu_percent, Some(125.0));
            assert_eq!(current.disk_read_bytes_per_sec, None);
            assert_eq!(current.disk_write_bytes_per_sec, Some(20.0));
            let partly_reset = Counters {
                system_ticks: Some(100),
                ..old
            };
            assert_eq!(
                process()
                    .row(Some(partly_reset), Some(2.0), Some(100), None)
                    .cpu_percent,
                None
            );
            for r in [row((51, 1234), None), row((51, 4321), Some(2.0))] {
                assert_eq!(r.cpu_percent, None);
                assert_eq!(r.disk_write_bytes_per_sec, None);
                assert_eq!(r.memory_bytes, Some(40960));
            }
            let base = Time {
                instant: Instant::now(),
                ms: 40_000,
            };
            let time = |secs, ms| Time {
                instant: base.instant + Duration::from_secs(secs),
                ms,
            };
            assert_eq!(time(3, 43_000).since(base), Some(Duration::from_secs(3)));
            assert_eq!(time(16, 43_000).since(base), None);
            assert_eq!(time(3, 56_000).since(base), None);
            assert_eq!(time(3, 39_000).since(base), None);
        }

        #[test]
        fn rankings_filter_all_identities_and_distinguish_zero_from_unavailable() {
            let mut rows: Vec<_> = (1..=25)
                .map(|pid| Row {
                    pid,
                    name: format!("Équipe {pid}"),
                    cpu_percent: Some(0.0),
                    memory_bytes: Some(u64::from(pid)),
                    ..Default::default()
                })
                .collect();
            rows[0].network_rx_bytes_per_sec = Some(6.0);
            rows[0].network_tx_bytes_per_sec = Some(2.0);
            rows[1].network_rx_bytes_per_sec = Some(3.0);
            rows[1].network_tx_bytes_per_sec = Some(7.0);
            rows[2].network_rx_bytes_per_sec = Some(30.0);
            rows[8].disk_read_bytes_per_sec = Some(0.0);
            rows[8].disk_write_bytes_per_sec = Some(0.0);
            rows[9].name = "Other".to_owned();
            let frame = Frame {
                rows,
                sampled_at_ms: 9,
                warming_up: false,
                tcp: true,
            };
            let rank = |metric, query| frame.rank(metric, query);
            let pids = |s: Snapshot| s.rows.into_iter().map(|r| r.pid).collect::<Vec<_>>();
            let result = rank(Sort::Memory, "  éQUIPE ");
            assert_eq!(result.process_count, 25);
            assert_eq!(result.matched_count, 24);
            let expected: Vec<_> = (1..=25).rev().filter(|pid| *pid != 10).take(20).collect();
            assert_eq!(pids(result), expected);
            assert_eq!(pids(rank(Sort::Memory, "10")), vec![10]);
            assert_eq!(pids(rank(Sort::Cpu, "")), (1..=20).collect::<Vec<_>>());
            assert_eq!(pids(rank(Sort::Network, "")), vec![2, 1]);
            assert_eq!(pids(rank(Sort::Disk, "")), vec![9]);
            let none = rank(Sort::Disk, "25");
            assert_eq!(none.matched_count, 1);
            assert!(none.rows.is_empty());
            assert_eq!(rank(Sort::Network, "absent").matched_count, 0);
            assert_eq!(rank(Sort::Memory, "").network_scope, Some("tcp"));
        }
    }
}
