// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//! Ends the tunnel programs of this process when the app exits.
//!
//! Quit on a Mac (Cmd-Q, or the application menu) goes straight to the exit
//! event: it runs neither the provider's `stop` nor `Drop`. A tunnel program
//! has its own process group and no input pipe to watch, so without this it
//! stays connected, with nothing behind it, until DataConnect starts again.
//!
//! The list holds process ids and not the provider, because a tunnel that is
//! still connecting keeps its provider busy for up to 30 seconds. Windows
//! needs none of this: there a job object ends the program with the app.
//!
//! A tunnel that starts while the app closes is ended as soon as it is known.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

/// How long a tunnel gets to sign off before it is killed.
const GRACE: Duration = Duration::from_secs(2);

static RUNNING: RunningTunnels = RunningTunnels::new();

struct Tunnels {
    pids: Vec<libc::pid_t>,
    /// The app is closing. Set under the same lock as the list, so a tunnel is
    /// either in the list that `stop_all` reads or sees this.
    closing: bool,
}

struct RunningTunnels(Mutex<Tunnels>);

/// Keeps one tunnel in the list until its owner has seen it end.
pub(crate) struct RunningTunnel {
    list: &'static RunningTunnels,
    pid: libc::pid_t,
}

/// `pid` is a child of this process and leads its own process group.
pub(crate) fn register(pid: u32) -> RunningTunnel {
    RUNNING.register(pid)
}

pub(crate) fn stop_all() {
    RUNNING.stop_all(GRACE);
}

#[cfg(test)]
pub(crate) fn ends_with_the_app(pid: u32) -> bool {
    RUNNING.tunnels().pids.contains(&(pid as libc::pid_t))
}

impl RunningTunnels {
    const fn new() -> Self {
        Self(Mutex::new(Tunnels {
            pids: Vec::new(),
            closing: false,
        }))
    }

    fn tunnels(&self) -> MutexGuard<'_, Tunnels> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn register(&'static self, pid: u32) -> RunningTunnel {
        let pid = pid as libc::pid_t;
        let mut tunnels = self.tunnels();
        tunnels.pids.push(pid);
        // Nobody would wait for it to sign off any more.
        if tunnels.closing && runs(pid) {
            signal_group(pid, libc::SIGKILL);
        }
        drop(tunnels);
        RunningTunnel { list: self, pid }
    }

    fn stop_all(&self, grace: Duration) {
        let mut left = {
            let mut tunnels = self.tunnels();
            tunnels.closing = true;
            tunnels.pids.clone()
        };
        left.retain(|&pid| runs(pid));
        for &pid in &left {
            signal_group(pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + grace;
        while !left.is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
            left.retain(|&pid| runs(pid));
        }
        for pid in left {
            signal_group(pid, libc::SIGKILL);
        }
    }
}

impl Drop for RunningTunnel {
    fn drop(&mut self) {
        self.list.tunnels().pids.retain(|&pid| pid != self.pid);
    }
}

/// Whether `pid` is a child of this process that has not ended. It leaves the
/// exit code for the owner. A number that the system gave to somebody else's
/// program is not our child, so it never gets a signal.
fn runs(pid: libc::pid_t) -> bool {
    // SAFETY: `waitid` only writes into `info`, which outlives the call.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        let options = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
        libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, options) == 0 && info.si_signo == 0
    }
}

fn signal_group(pid: libc::pid_t, signal: libc::c_int) {
    // SAFETY: `runs` just saw that this child, the leader of its own process
    // group, is still ours, so the group number belongs to it.
    unsafe {
        libc::kill(-pid, signal);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::{Child, Command, Stdio};

    fn list() -> &'static RunningTunnels {
        Box::leak(Box::new(RunningTunnels::new()))
    }

    /// Runs `script` and waits until it says that it is ready.
    fn program(script: &str) -> Child {
        let mut child = Command::new("sh")
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .expect("start the stand-in");
        let mut line = String::new();
        BufReader::new(child.stdout.take().expect("its output"))
            .read_line(&mut line)
            .expect("read its output");
        assert_eq!(line, "ready\n");
        child
    }

    const WAITS: &str = "echo ready; while :; do sleep 0.05; done";

    #[test]
    fn a_tunnel_that_signs_off_ends_by_itself() {
        let list = list();
        let mut child = program(&format!("trap 'exit 7' TERM; {WAITS}"));
        let _running = list.register(child.id());
        list.stop_all(Duration::from_secs(10));
        assert_eq!(child.wait().expect("its end").code(), Some(7));
    }

    #[test]
    fn a_tunnel_that_does_not_answer_is_killed() {
        let list = list();
        let mut child = program(&format!("trap '' TERM; {WAITS}"));
        let _running = list.register(child.id());
        list.stop_all(Duration::from_millis(200));
        assert_eq!(child.wait().expect("its end").signal(), Some(libc::SIGKILL));
    }

    #[test]
    fn a_tunnel_that_starts_while_the_app_closes_is_ended() {
        let list = list();
        list.stop_all(Duration::ZERO);
        let mut child = program(WAITS);
        let _running = list.register(child.id());
        assert_eq!(child.wait().expect("its end").signal(), Some(libc::SIGKILL));
    }

    #[test]
    fn a_tunnel_that_its_owner_let_go_is_left_alone() {
        let list = list();
        let mut child = program(WAITS);
        drop(list.register(child.id()));
        list.stop_all(Duration::from_millis(200));
        assert!(child.try_wait().expect("look at it").is_none());
        signal_group(child.id() as libc::pid_t, libc::SIGKILL);
        child.wait().expect("its end");
    }

    #[test]
    fn a_number_that_is_not_our_child_gets_no_signal() {
        let mut child = program(WAITS);
        let pid = child.id() as libc::pid_t;
        assert!(runs(pid));
        signal_group(pid, libc::SIGKILL);
        child.wait().expect("its end");
        assert!(!runs(pid));
        assert!(!runs(1), "somebody else's program");
    }
}
