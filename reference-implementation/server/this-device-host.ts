// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one answer to "does this host or address name the device the server runs
 * on". Every gate that decides "local", "loopback" or "this device" calls it.
 *
 * It accepts the exact name `localhost`, an IPv4 address in 127.0.0.0/8, `::1`,
 * and the IPv4-mapped form of 127.0.0.0/8. It reads the value as an address
 * (the WHATWG URL parser, which also folds `127.1` and `0x7f.1` to
 * `127.0.0.1`) and never tests the start or end of a string. So
 * `127.evil.example`, `127.0.0.1.nip.io`, `x.localhost`, `localhost.evil.com`,
 * `0.0.0.0` and `my-laptop.local` are not this device.
 *
 * It takes a bare host or address: no port, no scheme. Brackets and a
 * trailing dot are allowed. It has no imports so the server and the console
 * both load it.
 */
export function isThisDeviceHost(value: string | null | undefined): boolean {
  if (typeof value !== "string") {
    return false
  }
  let host = value.trim().toLowerCase()
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1)
  }
  host = host.replace(/\.+$/, "")
  if (host === "localhost") {
    return true
  }
  if (host === "" || /[\s/?#@\\[\]%]/.test(host)) {
    return false
  }
  let canonical: string
  try {
    canonical = new URL(`http://${host.includes(":") ? `[${host}]` : host}/`).hostname
  } catch {
    return false
  }
  if (canonical.startsWith("[") && canonical.endsWith("]")) {
    const v6 = canonical.slice(1, -1)
    return v6 === "::1" || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(v6)
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(canonical)
}
