// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/// Send a signal to an entire process group (negative PID).
/// Falls back to single-process signal if pgid lookup fails.
#[cfg(unix)]
pub fn kill_process_group(pid: u32, signal: libc::c_int) {
    let pgid = unsafe { libc::getpgid(pid as libc::pid_t) };
    if pgid > 0 {
        log::info!("Sending signal {} to process group {}", signal, pgid);
        unsafe { libc::kill(-pgid, signal) };
    } else {
        log::warn!("Could not get pgid for pid {}, sending to pid directly", pid);
        unsafe { libc::kill(pid as libc::pid_t, signal) };
    }
}
