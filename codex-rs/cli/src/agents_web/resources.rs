//! Three minutes of Linux host counters shared by all browser connections.

use super::preferences::Preferences;
use serde::Serialize;
use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::sync::Mutex;
use tokio::sync::watch;

const INTERVAL_MS: u64 = 3_000;
#[cfg(target_os = "linux")]
const SAMPLES: usize = 60;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Disk {
    used_bytes: Option<u64>,
    total_bytes: Option<u64>,
    read_bytes_per_sec: Option<f64>,
    write_bytes_per_sec: Option<f64>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    at_ms: u64,
    cpu_percent: Option<f64>,
    ram_used_bytes: Option<u64>,
    ram_total_bytes: Option<u64>,
    rx_bytes_per_sec: Option<f64>,
    tx_bytes_per_sec: Option<f64>,
    disks: BTreeMap<String, Disk>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    interval_ms: u64,
    incremental: bool,
    mounts: Vec<String>,
    selected_mounts: Vec<String>,
    samples: Vec<Sample>,
}

#[derive(Default)]
struct History {
    mounts: Vec<String>,
    samples: VecDeque<Sample>,
}
impl History {
    fn snapshot(&self, after_ms: Option<u64>, selected_mounts: Vec<String>) -> Snapshot {
        let after =
            after_ms.and_then(|at| self.samples.iter().position(|sample| sample.at_ms == at));
        Snapshot {
            interval_ms: INTERVAL_MS,
            incremental: after.is_some(),
            mounts: self.mounts.clone(),
            selected_mounts,
            samples: self
                .samples
                .iter()
                .skip(after.map_or(0, |i| i + 1))
                .cloned()
                .collect(),
        }
    }
    #[cfg(target_os = "linux")]
    fn push(&mut self, mounts: Vec<String>, sample: Sample) {
        self.mounts = mounts;
        if self
            .samples
            .back()
            .is_some_and(|last| last.at_ms >= sample.at_ms)
        {
            self.samples.clear();
        }
        if self.samples.len() == SAMPLES {
            self.samples.pop_front();
        }
        self.samples.push_back(sample);
    }
}

pub(super) struct Resources {
    latest: std::sync::Arc<Mutex<History>>,
    selected: watch::Receiver<Option<Preferences>>,
    #[cfg(target_os = "linux")]
    worker: tokio::task::JoinHandle<()>,
}

fn selected_mounts(settings: &watch::Receiver<Option<Preferences>>) -> Vec<String> {
    settings
        .borrow()
        .as_ref()
        .map(|p| p.resource_mounts().to_vec())
        .unwrap_or_else(|| vec!["/".to_owned()])
}

impl Resources {
    pub(super) fn start(selected: watch::Receiver<Option<Preferences>>) -> Self {
        let latest = std::sync::Arc::new(Mutex::new(History::default()));
        #[cfg(target_os = "linux")]
        let worker = tokio::spawn(linux::sample_loop(latest.clone(), selected.clone()));
        Self {
            latest,
            selected,
            #[cfg(target_os = "linux")]
            worker,
        }
    }

    pub(super) fn snapshot(&self, after_ms: Option<u64>) -> Snapshot {
        self.latest
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot(after_ms, selected_mounts(&self.selected))
    }
}

#[cfg(target_os = "linux")]
impl Drop for Resources {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use rustix::fs::AtFlags;
    use rustix::fs::Mode;
    use rustix::fs::OFlags;
    use rustix::fs::StatxFlags;
    use rustix::fs::fstatvfs;
    use rustix::fs::open;
    use rustix::fs::statx;
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;
    use std::time::Instant;
    use std::time::SystemTime;
    use std::time::UNIX_EPOCH;

    type Device = (u32, u32);
    type Counters = (u64, u64);
    type Interfaces = BTreeMap<u32, Counters>;

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Mount {
        id: u64,
        dev: Device,
    }

    fn mount_path(raw: &[u8]) -> Option<String> {
        let mut bytes = Vec::with_capacity(raw.len());
        let mut rest = raw;
        while let Some((&byte, tail)) = rest.split_first() {
            if byte == b'\\' {
                let (code, next) = tail.split_at_checked(3)?;
                bytes.push(match code {
                    b"040" => b' ',
                    b"011" => b'\t',
                    b"012" => b'\n',
                    b"134" => b'\\',
                    _ => return None,
                });
                rest = next;
            } else {
                bytes.push(byte);
                rest = tail;
            }
        }
        let path = String::from_utf8(bytes).ok()?;
        path.starts_with('/').then_some(path)
    }

    fn device(s: &[u8]) -> Option<Device> {
        let (a, b) = std::str::from_utf8(s).ok()?.split_once(':')?;
        Some((a.parse().ok()?, b.parse().ok()?))
    }

    fn parse_mount(line: &[u8]) -> Option<(String, Mount, &str)> {
        let mut fields = line.split(|&c| c == b' ');
        let id = std::str::from_utf8(fields.next()?).ok()?.parse().ok()?;
        let dev = device(fields.nth(1)?)?;
        let path = mount_path(fields.nth(1)?)?;
        fields.find(|f| *f == b"-")?;
        Some((
            path,
            Mount { id, dev },
            std::str::from_utf8(fields.next()?).ok()?,
        ))
    }

    fn mount_table(text: &[u8], filesystems: &str) -> BTreeMap<String, Mount> {
        let block_types: BTreeSet<_> = filesystems
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace();
                let name = fields.next()?;
                (fields.next().is_none() && name != "nodev").then_some(name)
            })
            .collect();
        let mut mounts = BTreeMap::new();
        for line in text.split(|&c| c == b'\n') {
            let Some((path, mount, kind)) = parse_mount(line) else {
                continue;
            };
            if block_types.contains(kind)
                || matches!(kind, "zfs" | "bcachefs")
                || (path == "/" && kind == "overlay")
            {
                mounts.insert(path, mount);
            } else {
                mounts.remove(&path);
            }
        }
        mounts
    }

    // O_PATH pins the selected mount through concurrent unmounts. Mountinfo's ID
    // also distinguishes a bind mount from another mount of the same device.
    fn mounted_directory(path: &str, mount: Mount) -> Option<rustix::fd::OwnedFd> {
        let fd = open(
            path,
            OFlags::PATH | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .ok()?;
        let stat = statx(&fd, "", AtFlags::EMPTY_PATH, StatxFlags::MNT_ID).ok()?;
        if stat.stx_mask & StatxFlags::MNT_ID.bits() == 0
            || stat.stx_mnt_id != mount.id
            || (stat.stx_dev_major, stat.stx_dev_minor) != mount.dev
        {
            return None;
        }
        Some(fd)
    }

    fn usage(fd: &rustix::fd::OwnedFd) -> Option<Counters> {
        let fs = fstatvfs(fd).ok()?;
        capacity(
            fs.f_blocks,
            fs.f_bfree,
            if fs.f_frsize > 0 {
                fs.f_frsize
            } else {
                fs.f_bsize
            },
        )
    }
    fn capacity(blocks: u64, free: u64, unit: u64) -> Option<Counters> {
        if blocks == 0 || unit == 0 {
            return None;
        }
        Some((
            blocks.checked_sub(free)?.checked_mul(unit)?,
            blocks.checked_mul(unit)?,
        ))
    }

    fn disk_counters(text: &str) -> BTreeMap<Device, Counters> {
        text.lines()
            .filter_map(|line| {
                let mut f = line.split_whitespace();
                let dev = (f.next()?.parse().ok()?, f.next()?.parse().ok()?);
                let read = f.nth(3)?.parse::<u64>().ok()?;
                let write = f.nth(3)?.parse::<u64>().ok()?;
                // Linux diskstats always reports sectors in 512-byte units.
                Some((dev, (read.checked_mul(512)?, write.checked_mul(512)?)))
            })
            .collect()
    }

    fn cpu(text: &str) -> Option<[u64; 8]> {
        let mut fields = text.lines().next()?.split_whitespace();
        if fields.next()? != "cpu" {
            return None;
        }
        // Linux includes guest and guest_nice in user and nice already.
        let mut out = [0; 8];
        for n in &mut out {
            *n = fields.next()?.parse().ok()?;
        }
        Some(out)
    }

    fn cpu_percent(old: &[u64; 8], new: &[u64; 8]) -> Option<f64> {
        let mut total = 0u64;
        let mut busy = 0u64;
        for (i, (old, new)) in old.iter().zip(new).enumerate() {
            let delta = new.checked_sub(*old)?;
            total = total.checked_add(delta)?;
            if i != 3 && i != 4 {
                busy = busy.checked_add(delta)?;
            }
        }
        (total > 0).then(|| 100.0 * (busy as f64) / (total as f64))
    }

    fn memory(text: &str) -> (Option<u64>, Option<u64>) {
        let mut total = None;
        let mut available = None;
        for line in text.lines() {
            let mut f = line.split_whitespace();
            let destination = match f.next() {
                Some("MemTotal:") => &mut total,
                Some("MemAvailable:") => &mut available,
                _ => continue,
            };
            let kib = f.next().and_then(|n| n.parse::<u64>().ok());
            if f.next() == Some("kB") {
                *destination = kib.and_then(|n| n.checked_mul(1024));
            }
        }
        (
            total.zip(available).and_then(|(t, a)| t.checked_sub(a)),
            total,
        )
    }

    #[derive(Default)]
    struct Interface {
        index: u32,
        link: u32,
        hardware: bool,
        lower: bool,
        master: bool,
        loopback: bool,
        counters: Counters,
    }

    fn aggregate(interfaces: &[Interface]) -> Option<Interfaces> {
        let indices: BTreeSet<_> = interfaces.iter().map(|n| n.index).collect();
        if indices.len() != interfaces.len() {
            return None;
        }
        let physical = interfaces
            .iter()
            .any(|n| n.hardware && !n.lower && !n.loopback);
        // Count hardware leaves, including member NICs of a bond or bridge. On a
        // container-only network, count unenslaved links whose peer is outside its namespace.
        let interfaces = interfaces.iter().filter(|n| {
            !n.loopback
                && !n.lower
                && (if physical {
                    n.hardware
                } else {
                    !n.master && n.index != n.link && !indices.contains(&n.link)
                })
        });
        let counters: Interfaces = interfaces.map(|n| (n.index, n.counters)).collect();
        (!counters.is_empty()).then_some(counters)
    }

    fn number(path: &Path) -> Option<u32> {
        fs::read_to_string(path).ok()?.trim().parse().ok()
    }
    fn network(text: &str, sys: &Path) -> Option<Interfaces> {
        let mut interfaces = Vec::new();
        for line in text.lines().skip(2) {
            let (name, counters) = line.rsplit_once(':')?;
            let name = name.trim();
            if name.is_empty() || name.contains('/') || name == "." || name == ".." {
                return None;
            }
            let path = sys.join(name);
            let mut f = counters.split_whitespace();
            let rx = f.next()?.parse().ok()?;
            let tx = f.nth(7)?.parse().ok()?;
            let mut lower = false;
            for entry in fs::read_dir(&path).ok()? {
                if entry
                    .ok()?
                    .file_name()
                    .as_encoded_bytes()
                    .starts_with(b"lower_")
                {
                    lower = true;
                    break;
                }
            }
            interfaces.push(Interface {
                index: number(&path.join("ifindex"))?,
                link: number(&path.join("iflink"))?,
                hardware: path.join("device").try_exists().ok()?,
                master: path.join("master").try_exists().ok()?,
                loopback: number(&path.join("type"))? == 772,
                lower,
                counters: (rx, tx),
            });
        }
        aggregate(&interfaces)
    }

    struct MountedDisk {
        mount: Mount,
        space: Option<Counters>,
        io: Option<Counters>,
    }

    #[derive(Default)]
    struct Reading {
        cpu: Option<[u64; 8]>,
        net: Option<Interfaces>,
        ram: (Option<u64>, Option<u64>),
        disks: BTreeMap<String, MountedDisk>,
    }
    fn read(selected: &[String]) -> (Reading, Vec<String>) {
        let mounts = fs::read("/proc/self/mountinfo")
            .ok()
            .zip(fs::read_to_string("/proc/filesystems").ok())
            .map(|(info, kinds)| mount_table(&info, &kinds))
            .unwrap_or_default();
        let devs = fs::read_to_string("/proc/diskstats")
            .ok()
            .map(|s| disk_counters(&s))
            .unwrap_or_default();
        let mut reading = Reading {
            cpu: fs::read_to_string("/proc/stat")
                .ok()
                .as_deref()
                .and_then(cpu),
            net: fs::read_to_string("/proc/net/dev")
                .ok()
                .and_then(|s| network(&s, Path::new("/sys/class/net"))),
            ram: memory(&fs::read_to_string("/proc/meminfo").unwrap_or_default()),
            ..Default::default()
        };
        for wanted in selected {
            let name = wanted.trim_end_matches('/');
            let name = if name.is_empty() { "/" } else { name };
            if !wanted.starts_with('/') {
                continue;
            }
            if let Some(mount) = mounts.get(name) {
                let fd = mounted_directory(name, *mount);
                let size = fd.as_ref().and_then(usage);
                let counters = fd.as_ref().and_then(|_| devs.get(&mount.dev).copied());
                reading.disks.insert(
                    wanted.clone(),
                    MountedDisk {
                        mount: *mount,
                        space: size,
                        io: counters,
                    },
                );
            }
        }
        (reading, mounts.into_keys().collect())
    }

    fn net_delta(old: &Interfaces, new: &Interfaces) -> (Option<u64>, Option<u64>) {
        if !old.keys().eq(new.keys()) {
            return (None, None);
        }
        let sum = |rx: bool| {
            new.iter().try_fold(0u64, |sum, (id, (a, b))| {
                let before = old[id];
                sum.checked_add(if rx {
                    a.checked_sub(before.0)?
                } else {
                    b.checked_sub(before.1)?
                })
            })
        };
        (sum(true), sum(false))
    }

    fn sample(
        now: &Reading,
        prev: Option<&Reading>,
        elapsed: Duration,
        selected: &[String],
        at_ms: u64,
    ) -> Sample {
        let seconds = elapsed.as_secs_f64();
        let rate = |n: Option<u64>| n.map(|n| n as f64 / seconds);
        let prev = prev
            .filter(|_| !elapsed.is_zero() && elapsed <= Duration::from_millis(2 * INTERVAL_MS));
        let mut sample = Sample {
            at_ms,
            cpu_percent: prev.and_then(|p| cpu_percent(p.cpu.as_ref()?, now.cpu.as_ref()?)),
            ram_used_bytes: now.ram.0,
            ram_total_bytes: now.ram.1,
            ..Default::default()
        };
        if let Some((old, new)) = prev.and_then(|p| p.net.as_ref()).zip(now.net.as_ref()) {
            let (rx, tx) = net_delta(old, new);
            sample.rx_bytes_per_sec = rate(rx);
            sample.tx_bytes_per_sec = rate(tx);
        }
        for path in selected {
            let mut disk = Disk::default();
            if let Some(current) = now.disks.get(path) {
                if let Some((used, total)) = current.space {
                    disk.used_bytes = Some(used);
                    disk.total_bytes = Some(total);
                }
                if let Some(old) = prev.and_then(|p| p.disks.get(path))
                    && old.mount == current.mount
                    && let (Some(before), Some(after)) = (old.io, current.io)
                {
                    disk.read_bytes_per_sec = rate(after.0.checked_sub(before.0));
                    disk.write_bytes_per_sec = rate(after.1.checked_sub(before.1));
                }
            }
            sample.disks.insert(path.clone(), disk);
        }
        sample
    }

    fn rate_interval(monotonic: Duration, wall_ms: Option<u64>) -> Duration {
        if wall_ms.is_some_and(|ms| ms > 0 && ms <= 2 * INTERVAL_MS) {
            monotonic
        } else {
            Duration::ZERO
        }
    }

    pub(super) async fn sample_loop(
        latest: Arc<Mutex<History>>,
        selected: watch::Receiver<Option<Preferences>>,
    ) {
        let mut tick = tokio::time::interval(Duration::from_millis(INTERVAL_MS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut previous = None;
        loop {
            tick.tick().await;
            let paths = selected_mounts(&selected);
            let Ok((now, at_ms, reading, mounts, sampled)) =
                tokio::task::spawn_blocking(move || {
                    let now = Instant::now();
                    let at_ms = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as u64;
                    let (reading, mounts) = read(&paths);
                    (now, at_ms, reading, mounts, paths)
                })
                .await
            else {
                previous = None;
                continue;
            };
            // CLOCK_MONOTONIC can stop during suspend. Reject a missing wall-clock
            // interval or a backwards clock step as well as a stalled sampling worker.
            let elapsed = previous.as_ref().map_or(Duration::ZERO, |(then, wall, _)| {
                rate_interval(
                    now.saturating_duration_since(*then),
                    at_ms.checked_sub(*wall),
                )
            });
            let next = sample(
                &reading,
                previous.as_ref().map(|(_, _, r)| r),
                elapsed,
                &sampled,
                at_ms,
            );
            previous = Some((now, at_ms, reading));
            latest
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(mounts, next);
        }
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        use serde_json::json;

        #[test]
        fn cpu_and_memory_use_linux_accounting_and_keep_missing_values_unknown() {
            let old = cpu("cpu 100 20 30 1000 10 4 5 2 40 10\ncpu0 0 0 0 0").unwrap();
            let new = cpu("cpu 120 30 36 1030 26 6 9 14 90 25").unwrap();
            assert_eq!(cpu_percent(&old, &new), Some(54.0));
            assert_eq!(cpu_percent(&old, &old), None);
            assert_eq!(cpu_percent(&new, &old), None);
            assert!(cpu("cpu broken 0 0 0").is_none());
            assert_eq!(
                memory("MemTotal: 1000 kB\nMemFree: 200 kB\nMemAvailable: 400 kB"),
                (Some(600 * 1024), Some(1000 * 1024))
            );
            assert_eq!(
                memory("MemTotal: 1000 kB\nMemFree: 200 kB"),
                (None, Some(1000 * 1024))
            );
            assert_eq!(
                memory("MemAvailable: 3 kB\nMemTotal: 2 kB"),
                (None, Some(2048))
            );
            assert_eq!(memory("MemTotal: 18446744073709551615 kB"), (None, None));
        }

        #[test]
        fn mountinfo_keeps_exact_local_devices_and_decodes_kernel_path_escapes() {
            let text=b"41 10 8:2 / / rw - ext4 /dev/root rw\n42 41 253:7 / /build\\040files rw shared:2 - xfs /dev/mapper/build rw\n43 41 8:2 /sub /bind\\134mount rw - ext4 /dev/root rw\n44 41 0:5 / /proc rw - proc proc rw\n45 41 0:6 / /ram rw - tmpfs none rw\n46 41 0:7 / /remote rw - nfs server:/share rw\n47 41 0:8 / /upper rw - overlay overlay rw\n48 41 0:9 / /pool rw - zfs pool/root rw\n49 41 252:4 / /bad\\012name rw - xfs /dev/test rw\n50 41 252:4 / /bad\\099escape rw - xfs /dev/test rw\n51 41 8:2 / /hidden rw - ext4 /dev/root rw\n52 41 0:6 / /hidden rw - tmpfs none rw\n";
            let kinds = "nodev\tproc\nnodev\ttmpfs\nnodev\tnfs\nnodev\toverlay\nnodev\tzfs\n\text4\n\txfs\n";
            let mounts = mount_table(text, kinds);
            assert_eq!(
                mounts.keys().map(String::as_str).collect::<Vec<_>>(),
                ["/", "/bad\nname", "/bind\\mount", "/build files", "/pool"]
            );
            assert_eq!(mounts["/build files"].dev, (253, 7));
            assert_eq!(mounts["/bind\\mount"].id, 43);
            assert!(
                mount_table(b"1 0 0:77 / / rw - overlay overlay rw\n", kinds).contains_key("/")
            );
            assert_eq!(capacity(100, 40, 4096), Some((60 * 4096, 100 * 4096)));
            assert_eq!(capacity(100, 101, 4096), None);
            assert_eq!(capacity(u64::MAX, 3, 4096), None);
        }

        fn interface(index: u32, link: u32, hardware: bool) -> Interface {
            Interface {
                index,
                link,
                hardware,
                counters: (u64::from(index), 100 * u64::from(index)),
                ..Default::default()
            }
        }
        #[test]
        fn network_counts_each_device_leaf_once_or_namespace_edges_without_hardware() {
            let devices = [
                Interface {
                    loopback: true,
                    ..interface(1, 1, false)
                },
                Interface {
                    master: true,
                    ..interface(2, 2, true)
                },
                Interface {
                    master: true,
                    ..interface(3, 3, true)
                },
                interface(4, 4, true),
                Interface {
                    lower: true,
                    ..interface(5, 5, false)
                },
                Interface {
                    lower: true,
                    ..interface(6, 2, false)
                },
                interface(7, 99, false),
            ];
            let old = aggregate(&devices).unwrap();
            assert_eq!(old.keys().copied().collect::<Vec<_>>(), [2, 3, 4]);
            let new = BTreeMap::from([(2, (4, 210)), (3, (6, 320)), (4, (9, 430))]);
            assert_eq!(net_delta(&old, &new), (Some(10), Some(60)));
            let mut reset = new.clone();
            reset.get_mut(&2).unwrap().0 = 0;
            assert_eq!(net_delta(&old, &reset), (None, Some(60)));
            reset.remove(&3);
            assert_eq!(net_delta(&old, &reset), (None, None));
            let virtuals = [
                interface(1, 2, false),
                interface(2, 1, false),
                interface(3, 75, false),
                Interface {
                    master: true,
                    ..interface(4, 76, false)
                },
                Interface {
                    loopback: true,
                    ..interface(5, 5, false)
                },
            ];
            assert_eq!(
                aggregate(&virtuals).unwrap(),
                BTreeMap::from([(3, (3, 300))])
            );
            assert!(aggregate(&[]).is_none());
        }

        #[test]
        fn network_reads_64_bit_byte_columns_and_multiple_sysfs_devices() {
            let dir = tempfile::tempdir().unwrap();
            for (name, id) in [("one", 21), ("two", 22)] {
                let iface = dir.path().join(name);
                fs::create_dir_all(iface.join("device")).unwrap();
                for (attribute, n) in [("ifindex", id), ("iflink", id), ("type", 1)] {
                    fs::write(iface.join(attribute), n.to_string()).unwrap();
                }
            }
            let input = "Inter-| Receive | Transmit\n face | bytes | bytes\n one: 8589934592 1 2 3 4 5 6 7 100 9 10 11 12 13 14 15\n two: 22 1 2 3 4 5 6 7 2200 9 10 11 12 13 14 15\n";
            assert_eq!(
                network(input, dir.path()).unwrap(),
                BTreeMap::from([(21, (8589934592, 100)), (22, (22, 2200))])
            );
            fs::remove_file(dir.path().join("one/ifindex")).unwrap();
            assert!(network(input, dir.path()).is_none());
        }

        fn reading(id: u64, ticks: u64, disk: Counters) -> Reading {
            Reading {
                cpu: Some([ticks, 0, 0, ticks, 0, 0, 0, 0]),
                net: Some(BTreeMap::from([(1, (ticks * 100, ticks * 200))])),
                ram: (Some(256), Some(1024)),
                disks: BTreeMap::from([(
                    "/".into(),
                    MountedDisk {
                        mount: Mount { id, dev: (9, 0) },
                        space: Some((300, 500)),
                        io: Some(disk),
                    },
                )]),
            }
        }
        #[test]
        fn per_mount_rates_track_the_exact_kernel_device_and_restart_after_gaps() {
            let stats = disk_counters(
                "8 0 disk0 900 2 30 40 5 6 70 80 0 100 200\n9 0 raid0 100 20 11 40 50 60 19 80 0 100 200\n8 1 part 1 0 3 0 5 0 7 0 0 0 0\ninvalid row",
            );
            assert_eq!(stats[&(9, 0)], (11 * 512, 19 * 512));
            assert_eq!(stats[&(8, 1)], (3 * 512, 7 * 512));
            let old = reading(171, 1, (100, 200));
            let new = reading(171, 7, (160, 212));
            let paths = vec!["/".to_string(), "/gone".to_string()];
            let warm = sample(&old, None, Duration::ZERO, &paths, 100);
            assert_eq!(warm.cpu_percent, None);
            assert_eq!(warm.ram_used_bytes, Some(256));
            assert_eq!(warm.disks["/"].used_bytes, Some(300));
            assert_eq!(warm.disks["/"].read_bytes_per_sec, None);
            let tick = Duration::from_secs(3);
            let actual = sample(&new, Some(&old), tick, &paths, 3100);
            assert_eq!(actual.cpu_percent, Some(50.0));
            assert_eq!(actual.rx_bytes_per_sec, Some(200.0));
            assert_eq!(actual.tx_bytes_per_sec, Some(400.0));
            assert_eq!(actual.disks["/"].read_bytes_per_sec, Some(20.0));
            assert_eq!(actual.disks["/"].write_bytes_per_sec, Some(4.0));
            assert_eq!(actual.disks["/gone"].total_bytes, None);
            for elapsed in [
                rate_interval(tick, Some(30000)),
                rate_interval(tick, None),
                Duration::ZERO,
                Duration::from_secs(10),
            ] {
                let gap = sample(&new, Some(&old), elapsed, &paths, 33100);
                assert_eq!(gap.cpu_percent, None);
                assert_eq!(gap.rx_bytes_per_sec, None);
                assert_eq!(gap.disks["/"].read_bytes_per_sec, None);
                assert_eq!(gap.disks["/"].total_bytes, Some(500));
            }
            let remount = sample(
                &reading(200, 9, (800, 1200)),
                Some(&new),
                tick,
                &paths,
                6100,
            );
            assert_eq!(remount.disks["/"].read_bytes_per_sec, None);
            let reset = sample(&reading(171, 9, (2, 512)), Some(&new), tick, &paths, 6100);
            assert_eq!(reset.disks["/"].read_bytes_per_sec, None);
            assert_eq!(reset.disks["/"].write_bytes_per_sec, Some(100.0));
        }

        #[test]
        fn history_is_bounded_and_serializes_missing_data_as_null() {
            let mut history = History::default();
            for i in 0..75 {
                history.push(
                    vec!["/".into()],
                    Sample {
                        at_ms: i * 3000,
                        ..Default::default()
                    },
                );
            }
            assert_eq!(history.samples.len(), 60);
            assert_eq!(history.samples[0].at_ms, 45000);
            let wire = serde_json::to_value(history.snapshot(None, vec!["/".into()])).unwrap();
            assert_eq!(wire["incremental"], false);
            let next = history.snapshot(Some(219000), vec!["/missing".into()]);
            assert!(next.incremental);
            assert_eq!(next.samples.len(), 1);
            assert_eq!(next.samples[0].at_ms, 222000);
            assert_eq!(next.mounts, ["/"]);
            assert_eq!(next.selected_mounts, ["/missing"]);
            let current = history.snapshot(Some(222000), vec![]);
            assert!(current.incremental && current.samples.is_empty());
            for after in [0, 219001, 500000] {
                let all = history.snapshot(Some(after), vec![]);
                assert!(!all.incremental);
                assert_eq!(all.samples.len(), 60);
            }
            history.push(
                vec![],
                Sample {
                    at_ms: 15000,
                    ..Default::default()
                },
            );
            assert!(!history.snapshot(Some(222000), vec![]).incremental);
            assert_eq!(history.samples.len(), 1);
            history.push(
                vec![],
                Sample {
                    at_ms: 15000,
                    ..Default::default()
                },
            );
            assert_eq!(history.samples.len(), 1);
            assert_eq!(wire["intervalMs"], 3000);
            assert_eq!(wire["mounts"], json!(["/"]));
            assert_eq!(wire["selectedMounts"], json!(["/"]));
            assert_eq!(
                wire["samples"][59],
                json!({"atMs":222000,"cpuPercent":null,"ramUsedBytes":null,"ramTotalBytes":null,"rxBytesPerSec":null,"txBytesPerSec":null,"disks":{}})
            );
        }
    }
}
