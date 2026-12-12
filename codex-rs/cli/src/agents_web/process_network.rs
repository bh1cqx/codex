//! TCP payload counters for sockets uniquely held by a visible process in this network namespace.

use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::mem::size_of;
use std::mem::zeroed;
use std::os::fd::AsRawFd;
use std::os::fd::FromRawFd;
use std::os::fd::OwnedFd;
use std::os::unix::fs::MetadataExt;
use std::time::Duration;
use std::time::Instant;

type Process = (u32, u64); // PID and process start time in clock ticks.
type Rates = HashMap<Process, (f64, f64, bool)>; // RX/s, TX/s, partial TCP coverage.

const MAX_SOCKETS: usize = 65_536;
const MAX_DESCRIPTORS: usize = 262_144;
const MAX_PROCESSES: usize = 32_768;
const MAX_DATAGRAMS: usize = 1_024;
const DUMP_TIMEOUT: Duration = Duration::from_millis(250);
const FD_SCAN_TIMEOUT: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct SocketId {
    inode: u32,
    cookie: u64,
}

#[derive(Clone, Copy, Debug, Default)]
struct Bytes {
    received: u64,
    sent: u64,
}

#[derive(Default)]
struct SocketSet {
    unique: HashMap<SocketId, Bytes>,
    incomplete: bool,
}
type Processes = HashMap<Process, SocketSet>;
type Inventory = HashMap<u32, (SocketId, Option<Bytes>)>;

#[derive(Default)]
pub(super) struct ProcessNetwork {
    previous: Option<(Instant, Processes)>,
    supported: bool,
}

impl ProcessNetwork {
    pub(super) fn supported(&self) -> bool {
        self.supported
    }

    pub(super) fn sample(&mut self, processes: &[Process], now: Instant) -> Rates {
        let inventory = tcp_sockets();
        self.supported = inventory.as_ref().is_some_and(|sockets| {
            sockets.is_empty() || sockets.values().any(|(_, counts)| counts.is_some())
        });
        let current = inventory.and_then(|sockets| process_sockets(processes, &sockets));
        self.update(now, current)
    }

    fn update(&mut self, now: Instant, current: Option<Processes>) -> Rates {
        let previous = self.previous.take();
        let mut rates = HashMap::new();
        if let Some(current) = current {
            if let Some((time, old)) = previous
                && let Some(elapsed) = now.checked_duration_since(time)
                && !elapsed.is_zero()
            {
                for (process, sockets) in &current {
                    if let Some((delta, partial)) =
                        old.get(process).and_then(|was| socket_delta(was, sockets))
                    {
                        let seconds = elapsed.as_secs_f64();
                        rates.insert(
                            *process,
                            (
                                delta.received as f64 / seconds,
                                delta.sent as f64 / seconds,
                                partial,
                            ),
                        );
                    }
                }
            }
            self.previous = Some((now, current));
        }
        rates
    }
}

fn socket_delta(old: &SocketSet, new: &SocketSet) -> Option<(Bytes, bool)> {
    if old.unique.is_empty() || new.unique.is_empty() {
        return None;
    }
    let mut partial = old.incomplete || new.incomplete || old.unique.len() != new.unique.len();
    let mut total = Bytes::default();
    for (id, current) in &new.unique {
        let Some(previous) = old.unique.get(id) else {
            partial = true;
            continue;
        };
        let (Some(rx), Some(tx)) = (
            current.received.checked_sub(previous.received),
            current.sent.checked_sub(previous.sent),
        ) else {
            partial = true;
            continue;
        };
        total.received = total.received.checked_add(rx)?;
        total.sent = total.sent.checked_add(tx)?;
    }
    (!partial || total.received > 0 || total.sent > 0).then_some((total, partial))
}

fn start_ticks(pid: u32) -> Option<u64> {
    let stat = fs::read(format!("/proc/{pid}/stat")).ok()?;
    // comm may contain spaces, parentheses and non-UTF-8 bytes.
    let end = stat.iter().rposition(|&b| b == b')')?;
    let value = stat
        .get(end + 1..)?
        .split(|b| b.is_ascii_whitespace())
        .filter(|field| !field.is_empty())
        .nth(19)?;
    std::str::from_utf8(value).ok()?.parse().ok()
}

fn process_sockets(processes: &[Process], inventory: &Inventory) -> Option<Processes> {
    if processes.len() > MAX_PROCESSES {
        return None;
    }
    let namespace = fs::metadata("/proc/self/ns/net").ok()?;
    let mut owners = HashMap::new();
    let mut incomplete = HashSet::new();
    let mut invalid = HashSet::new();
    let mut remaining = MAX_DESCRIPTORS;
    let deadline = Instant::now() + FD_SCAN_TIMEOUT;
    for &(pid, ticks) in processes {
        if Instant::now() >= deadline {
            return None;
        }
        let process = (pid, ticks);
        let Ok(fds) = fs::read_dir(format!("/proc/{pid}/fd")) else {
            continue;
        };
        let mut seen = HashSet::new();
        for fd in fds {
            remaining = remaining.checked_sub(1)?;
            if remaining.is_multiple_of(256) && Instant::now() >= deadline {
                return None;
            }
            let Ok(target) = fd.and_then(|entry| fs::read_link(entry.path())) else {
                incomplete.insert(process);
                continue;
            };
            let name = target.as_os_str().as_encoded_bytes();
            if let Some(raw) = name
                .strip_prefix(b"socket:[")
                .and_then(|r| r.strip_suffix(b"]"))
                && let Some(inode) = std::str::from_utf8(raw)
                    .ok()
                    .and_then(|v| v.parse::<u32>().ok())
                && inventory.contains_key(&inode)
            {
                seen.insert(inode);
            }
        }
        if seen.is_empty() {
            continue;
        }
        let same_namespace = fs::metadata(format!("/proc/{pid}/ns/net"))
            .is_ok_and(|ns| ns.dev() == namespace.dev() && ns.ino() == namespace.ino());
        if !same_namespace || start_ticks(pid) != Some(ticks) {
            invalid.insert(process);
        }
        for inode in seen {
            // No owner can claim an inode found in more than one process.
            let owner = owners.entry(inode).or_insert(Some(process));
            if *owner != Some(process) {
                if let Some(other) = owner.take() {
                    incomplete.insert(other);
                }
                incomplete.insert(process);
            }
            if inventory[&inode].1.is_none() {
                incomplete.insert(process);
            }
        }
    }
    let mut result = Processes::new();
    for (inode, owner) in owners {
        let (id, counts) = inventory[&inode];
        if let (Some(pid), Some(bytes)) = (owner, counts)
            && !invalid.contains(&pid)
        {
            let sockets = result.entry(pid).or_default();
            sockets.incomplete = incomplete.contains(&pid);
            sockets.unique.insert(id, bytes);
        }
    }
    Some(result)
}

fn tcp_sockets() -> Option<Inventory> {
    // The connected netlink peer is the local kernel (port ID zero).
    let raw = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_DGRAM | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            libc::NETLINK_SOCK_DIAG,
        )
    };
    if raw < 0 {
        return None;
    }
    // SAFETY: socket returned a newly owned descriptor; zeroed sockaddr_nl is a valid address.
    let socket = unsafe { OwnedFd::from_raw_fd(raw) };
    let mut kernel: libc::sockaddr_nl = unsafe { zeroed() };
    kernel.nl_family = libc::AF_NETLINK as _;
    let address_len = size_of::<libc::sockaddr_nl>() as libc::socklen_t;
    if unsafe { libc::connect(raw, (&raw const kernel).cast(), address_len) } != 0 {
        return None;
    }
    let deadline = Instant::now() + DUMP_TIMEOUT;
    let mut inventory = HashMap::new();
    let mut buf = vec![0u8; 64 * 1024];
    for family in [libc::AF_INET, libc::AF_INET6] {
        if !dump(&socket, family as u8, deadline, &mut buf, &mut inventory) {
            return None;
        }
    }
    Some(inventory)
}

// Linux UAPI inet_diag_req_v2, inet_diag_msg, nlmsghdr and rtattr are native-endian.
const SOCK_DIAG_BY_FAMILY: u16 = 20;
const INET_DIAG_INFO: u16 = 2;
const NL_HEADER: usize = 16;
const DIAG_MESSAGE: usize = 72;
// Offsets of the append-only struct tcp_info fields tcpi_bytes_received and tcpi_bytes_sent.
const TCP_BYTES_RECEIVED: usize = 128;
const TCP_BYTES_SENT: usize = 200;

fn dump(
    socket: &OwnedFd,
    family: u8,
    deadline: Instant,
    buf: &mut [u8],
    out: &mut Inventory,
) -> bool {
    let fd = socket.as_raw_fd();
    let mut request = [0u8; NL_HEADER + 56];
    let length = request.len() as u32;
    request[..4].copy_from_slice(&length.to_ne_bytes());
    request[4..6].copy_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes());
    request[6..8].copy_from_slice(&((libc::NLM_F_DUMP | libc::NLM_F_REQUEST) as u16).to_ne_bytes());
    request[8..12].copy_from_slice(&u32::from(family).to_ne_bytes());
    request[16] = family;
    request[17] = libc::IPPROTO_TCP as u8;
    request[18] = 1 << (INET_DIAG_INFO - 1);
    // Listeners have no stream payload, and TIME_WAIT sockets have no owner FD.
    const TCP_LISTEN: u32 = 10;
    const TCP_TIME_WAIT: u32 = 6;
    let states = !(1u32 << TCP_LISTEN | 1u32 << TCP_TIME_WAIT);
    request[20..24].copy_from_slice(&states.to_ne_bytes());
    if unsafe { libc::send(fd, request.as_ptr().cast(), request.len(), 0) }
        != request.len() as isize
    {
        return false;
    }
    for _ in 0..MAX_DATAGRAMS {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let mut poll = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        if remaining.is_zero()
            || unsafe { libc::poll(&raw mut poll, 1, remaining.as_millis() as i32 + 1) } != 1
        {
            return false;
        }
        let n = unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), libc::MSG_TRUNC) };
        if n <= 0 || n as usize > buf.len() {
            return false;
        }
        match datagram(&buf[..n as usize], family, out) {
            Some(true) => return true,
            Some(false) => {}
            None => return false,
        }
    }
    false
}

fn word<const N: usize>(bytes: &[u8], offset: usize) -> Option<[u8; N]> {
    bytes.get(offset..offset + N)?.try_into().ok()
}

fn datagram(mut bytes: &[u8], family: u8, out: &mut Inventory) -> Option<bool> {
    while !bytes.is_empty() {
        let length = u32::from_ne_bytes(word(bytes, 0)?) as usize;
        let kind = u16::from_ne_bytes(word(bytes, 4)?);
        let flags = u16::from_ne_bytes(word(bytes, 6)?);
        let seq = u32::from_ne_bytes(word(bytes, 8)?);
        let body = bytes.get(NL_HEADER..length)?;
        if flags & libc::NLM_F_DUMP_INTR as u16 != 0 || seq != u32::from(family) {
            return None;
        }
        let next = bytes.get(length.next_multiple_of(4)..)?;
        match i32::from(kind) {
            libc::NLMSG_DONE => {
                let error = i32::from_ne_bytes(word(body, 0)?);
                return (error == 0 && next.is_empty()).then_some(true);
            }
            libc::NLMSG_NOOP => {}
            ty if ty == i32::from(SOCK_DIAG_BY_FAMILY) => {
                if *body.first()? != family {
                    return None;
                }
                let inode = u32::from_ne_bytes(word(body, 68)?);
                if inode != 0 {
                    let cookie = u64::from_ne_bytes(word(body, 44)?);
                    let counts = tcp_info(body.get(DIAG_MESSAGE..)?)?;
                    let counts = counts.filter(|_| cookie != u64::MAX);
                    let old = out.insert(inode, (SocketId { inode, cookie }, counts));
                    if old.is_some() || out.len() > MAX_SOCKETS {
                        return None;
                    }
                }
            }
            _ => return None,
        }
        bytes = next;
    }
    Some(false)
}

fn tcp_info(mut attrs: &[u8]) -> Option<Option<Bytes>> {
    let mut counters = None;
    while !attrs.is_empty() {
        let length = usize::from(u16::from_ne_bytes(word(attrs, 0)?));
        let kind = u16::from_ne_bytes(word(attrs, 2)?);
        let value = attrs.get(4..length)?;
        if kind == INET_DIAG_INFO {
            counters = word(value, TCP_BYTES_RECEIVED)
                .zip(word(value, TCP_BYTES_SENT))
                .map(|(rx, tx)| Bytes {
                    received: u64::from_ne_bytes(rx),
                    sent: u64::from_ne_bytes(tx),
                });
        }
        attrs = attrs.get(length.next_multiple_of(4)..)?;
    }
    Some(counters)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;
    use std::io::BufReader;
    use std::io::Write;
    use std::process::Child;
    use std::process::ChildStdin;
    use std::process::ChildStdout;
    use std::process::Command;
    use std::process::Stdio;

    const PROCESS: Process = (123, 42);
    const SOCKET: SocketId = SocketId {
        inode: 77,
        cookie: 1,
    };

    fn one(process: Process, id: SocketId, rx: u64, tx: u64) -> Processes {
        HashMap::from([(
            process,
            SocketSet {
                unique: HashMap::from([(
                    id,
                    Bytes {
                        received: rx,
                        sent: tx,
                    },
                )]),
                incomplete: false,
            },
        )])
    }

    #[test]
    fn only_comparable_socket_and_process_identities_get_rates() {
        let t = Instant::now();
        let mut n = ProcessNetwork::default();
        let read = |n: &mut ProcessNetwork, sec, obs| n.update(t + Duration::from_secs(sec), obs);
        assert!(read(&mut n, 0, Some(one(PROCESS, SOCKET, 7, 0))).is_empty());
        assert_eq!(
            read(&mut n, 2, Some(one(PROCESS, SOCKET, 11, 12)))[&PROCESS],
            (2.0, 6.0, false)
        );
        assert_eq!(
            read(&mut n, 3, Some(one(PROCESS, SOCKET, 11, 12)))[&PROCESS],
            (0.0, 0.0, false)
        );
        assert!(read(&mut n, 4, Some(one(PROCESS, SOCKET, 0, 18))).is_empty());
        let reused_socket = SocketId {
            cookie: 2,
            ..SOCKET
        };
        assert!(read(&mut n, 5, Some(one(PROCESS, reused_socket, 999, 999))).is_empty());
        let new_owner = (124, 43);
        assert!(read(&mut n, 6, Some(one(new_owner, reused_socket, 1000, 1001))).is_empty());
        let new_pid = (124, 99);
        assert!(read(&mut n, 7, Some(one(new_pid, reused_socket, 1001, 1001))).is_empty());
        assert!(read(&mut n, 8, None).is_empty());
        assert!(read(&mut n, 9, Some(one(new_pid, reused_socket, 1001, 1001))).is_empty());
        assert!(read(&mut n, 10, Some(HashMap::new())).is_empty());
        let mut additions = one(new_pid, reused_socket, 1003, 1004);
        additions
            .get_mut(&new_pid)
            .unwrap()
            .unique
            .insert(SOCKET, Bytes::default());
        assert!(read(&mut n, 11, Some(one(new_pid, reused_socket, 1003, 1004))).is_empty());
        assert!(read(&mut n, 12, Some(additions)).is_empty());
        assert!(read(&mut n, 13, Some(one(new_pid, reused_socket, 1003, 1004))).is_empty());
    }

    #[test]
    fn incomplete_dumps_and_short_counters_do_not_become_zero_traffic() {
        let family = libc::AF_INET as u8;
        let mut msg = [0u8; NL_HEADER + 4];
        let length = msg.len() as u32;
        msg[..4].copy_from_slice(&length.to_ne_bytes());
        msg[4..6].copy_from_slice(&(libc::NLMSG_DONE as u16).to_ne_bytes());
        msg[8..12].copy_from_slice(&u32::from(family).to_ne_bytes());
        let mut inventory = Inventory::new();
        assert_eq!(datagram(&msg, family, &mut inventory), Some(true));
        msg[6..8].copy_from_slice(&(libc::NLM_F_DUMP_INTR as u16).to_ne_bytes());
        assert_eq!(datagram(&msg, family, &mut inventory), None);
        msg[6..8].fill(0);
        msg[16..].copy_from_slice(&(-libc::ENOBUFS).to_ne_bytes());
        assert_eq!(datagram(&msg, family, &mut inventory), None);
        assert_eq!(datagram(&msg[..12], family, &mut inventory), None);
        let mut short = [0u8; 4 + 32];
        let size = short.len() as u16;
        short[..2].copy_from_slice(&size.to_ne_bytes());
        short[2..4].copy_from_slice(&INET_DIAG_INFO.to_ne_bytes());
        assert!(matches!(tcp_info(&short), Some(None)));
        short[..2].copy_from_slice(&0u16.to_ne_bytes());
        assert!(tcp_info(&short).is_none());
    }

    #[test]
    fn unobservable_or_changed_processes_get_no_rate() {
        let pid = std::process::id();
        let start = start_ticks(pid).unwrap();
        assert!(
            process_sockets(&[(pid, start), (0, 0)], &Inventory::new())
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn a_surviving_transfer_reports_a_lower_bound_when_another_socket_opens_or_closes() {
        let extra = SocketId {
            inode: 4,
            cookie: 88,
        };
        let mut n = ProcessNetwork::default();
        let begin = Instant::now();
        let sample = |n: &mut ProcessNetwork, sec, rx, tx, other: Option<Bytes>, incomplete| {
            let mut dataset = one(PROCESS, SOCKET, rx, tx);
            let process = dataset.get_mut(&PROCESS).unwrap();
            process.incomplete = incomplete;
            if let Some(v) = other {
                process.unique.insert(extra, v);
            }
            n.update(begin + Duration::from_secs(sec), Some(dataset))
                .get(&PROCESS)
                .copied()
        };
        assert_eq!(sample(&mut n, 0, 0, 0, None, false), None);
        assert_eq!(
            sample(
                &mut n,
                1,
                90,
                20,
                Some(Bytes {
                    received: 999,
                    sent: 400
                }),
                false
            ),
            Some((90.0, 20.0, true))
        );
        assert_eq!(
            sample(&mut n, 2, 120, 20, None, false),
            Some((30.0, 0.0, true))
        );
        assert_eq!(
            sample(&mut n, 3, 120, 20, Some(Bytes::default()), false),
            None
        );
        assert_eq!(sample(&mut n, 4, 120, 20, None, false), None);
        assert_eq!(
            sample(&mut n, 5, 120, 20, None, false),
            Some((0.0, 0.0, false))
        );
        // Any still-ambiguous socket precludes an observed idle rate.
        assert_eq!(
            sample(&mut n, 6, 120, 35, None, true),
            Some((0.0, 15.0, true))
        );
        assert_eq!(sample(&mut n, 7, 120, 35, None, true), None);
        assert_eq!(sample(&mut n, 8, 120, 35, None, false), None);
        assert_eq!(
            sample(&mut n, 9, 120, 35, None, false),
            Some((0.0, 0.0, false))
        );
    }

    // The children hold the two TCP endpoints independently. Only their control pipes are inspected.
    struct Peer {
        child: Child,
        input: ChildStdin,
        output: BufReader<ChildStdout>,
        identity: Process,
    }
    impl Peer {
        fn start(mode: &str, port: Option<u16>, v6: bool) -> Self {
            let script = r#"
import os,socket,sys
family=socket.AF_INET6 if sys.argv[3]=='6' else socket.AF_INET
address='::1' if family==socket.AF_INET6 else '127.0.0.1'
s=socket.socket(family,socket.SOCK_STREAM)
s.settimeout(4)
if sys.argv[1]=='server':
    s.bind((address,0));s.listen(1);print(s.getsockname()[1],flush=True)
    c,_=s.accept();s.close();s=c
else:s.connect((address,int(sys.argv[2])))
print('ready',flush=True)
for line in sys.stdin:
    words=line.split()
    if words[0]=='send':s.sendall(b'x'*int(words[1]))
    elif words[0]=='read':
        left=int(words[1])
        while left:
            part=s.recv(left)
            if not part:raise RuntimeError('closed')
            left-=len(part)
    elif words[0]=='dup':copy=os.dup(s.fileno())
    elif words[0]=='unshare':os.close(keep); os.waitpid(kid,0)
    elif words[0]=='share':
        wait,keep=os.pipe();kid=os.fork()
        if kid==0:
            os.close(keep);os.read(wait,1);os._exit(0)
        os.close(wait);print(kid,flush=True);continue
    elif words[0]=='close':s.close();break
    print('ok',flush=True)
"#;
            let mut cmd = Command::new("python3");
            cmd.args([
                "-I",
                "-c",
                script,
                mode,
                &port.unwrap_or(0).to_string(),
                if v6 { "6" } else { "4" },
            ]);
            let mut child = cmd
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("start loopback peer");
            let input = child.stdin.take().unwrap();
            let output = BufReader::new(child.stdout.take().unwrap());
            let identity = (child.id(), start_ticks(child.id()).expect("child identity"));
            Self {
                child,
                input,
                output,
                identity,
            }
        }
        fn line(&mut self) -> String {
            let mut line = String::new();
            self.output.read_line(&mut line).unwrap();
            line.trim().to_owned()
        }
        fn ask(&mut self, s: &str) -> String {
            writeln!(self.input, "{s}").unwrap();
            self.input.flush().unwrap();
            self.line()
        }
    }
    impl Drop for Peer {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    #[test]
    #[ignore = "requires Linux SOCK_DIAG, readable procfs and two Python loopback peers"]
    fn local_ipv4_ipv6_two_pids_duplicate_shared_idle_and_exit() {
        for v6 in [false, true] {
            let mut server = Peer::start("server", None, v6);
            let port = server.line().parse().unwrap();
            let mut client = Peer::start("client", Some(port), v6);
            assert_eq!(client.line(), "ready");
            assert_eq!(server.line(), "ready");
            let ends = [server.identity, client.identity];
            let stamp = Instant::now();
            let mut n = ProcessNetwork::default();
            let sample = |n: &mut ProcessNetwork, sec, ids: &[Process]| {
                n.sample(ids, stamp + Duration::from_secs(sec))
            };
            assert!(sample(&mut n, 0, &ends).is_empty());
            assert!(n.supported());
            assert_eq!(
                sample(&mut n, 1, &ends),
                HashMap::from([(ends[0], (0.0, 0.0, false)), (ends[1], (0.0, 0.0, false))])
            );
            assert_eq!(server.ask("dup"), "ok");
            assert_eq!(client.ask("send 65536"), "ok");
            assert_eq!(server.ask("read 65536"), "ok");
            assert_eq!(server.ask("send 16384"), "ok");
            assert_eq!(client.ask("read 16384"), "ok");
            let observed = sample(&mut n, 2, &ends);
            assert_eq!(observed[&ends[0]], (65536.0, 16384.0, false));
            assert_eq!(observed[&ends[1]], (16384.0, 65536.0, false));
            let reused = (ends[0].0, ends[0].1 + 1);
            assert!(
                process_sockets(&[reused], &tcp_sockets().unwrap())
                    .unwrap()
                    .is_empty()
            );
            let shared = server.ask("share").parse().unwrap();
            let new_owner = (shared, start_ticks(shared).unwrap());
            let shared_sample = sample(&mut n, 3, &[ends[0], ends[1], new_owner]);
            assert!(
                !shared_sample.contains_key(&ends[0]) && !shared_sample.contains_key(&new_owner)
            );
            assert_eq!(shared_sample[&ends[1]], (0.0, 0.0, false));
            assert_eq!(server.ask("unshare"), "ok");
            assert!(!sample(&mut n, 4, &ends).contains_key(&ends[0]));
            assert_eq!(sample(&mut n, 5, &ends)[&ends[0]], (0.0, 0.0, false));
            drop(client);
            assert!(!sample(&mut n, 6, &ends).contains_key(&ends[1]));
        }
    }
}
