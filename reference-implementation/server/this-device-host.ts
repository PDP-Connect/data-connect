// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one answer to "does this host or address name the device the server runs
 * on". Every gate that decides "local", "loopback" or "this device" calls it.
 *
 * It accepts only literals: the exact name `localhost`, a dotted IPv4 address
 * in 127.0.0.0/8, and `::1` or 127.0.0.0/8 mapped into IPv6 (`::ffff:127.0.0.1`,
 * the form a dual-stack socket reports), in any IPv6 spelling. It reads the
 * value as an address and never tests the start or end of a name, so
 * `127.evil.example`, `127.0.0.1.nip.io`, `x.localhost`, `localhost.`,
 * `localhost.evil.com`, `0.0.0.0` and `my-laptop.local` are not this device,
 * whatever they resolve to. Shorthand IPv4 (`127.1`, `0x7f.1`) is refused too:
 * a URL parser has already folded those to the dotted form.
 *
 * It takes a bare host or address: no port, no scheme. Brackets are for IPv6
 * only, so `[localhost]` and `[127.0.0.1]` are refused.
 * It has no imports so the server and the console (also in the browser) load it.
 */
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)"
const LOOPBACK_IPV4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`)
const LOOPBACK_MAPPED_IPV6 = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/

export function isThisDeviceHost(value: string | null | undefined): boolean {
  if (typeof value !== "string") {
    return false
  }
  let host = value.trim().toLowerCase()
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1)
    if (!host.includes(":")) {
      return false
    }
  }
  if (host === "localhost") {
    return true
  }
  if (!host.includes(":")) {
    return LOOPBACK_IPV4.test(host)
  }
  // The URL parser writes every valid IPv6 spelling in one canonical form, and refuses the rest.
  let canonical: string
  try {
    canonical = new URL(`http://[${host}]/`).hostname.slice(1, -1)
  } catch {
    return false
  }
  return canonical === "::1" || LOOPBACK_MAPPED_IPV6.test(canonical)
}
