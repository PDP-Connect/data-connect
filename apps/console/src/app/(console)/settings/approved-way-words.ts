// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The relay library's words for its ways, as it writes them. Pure data: tests and the practice pages build catalog rows from it.

/**
 * The words the relay library writes for a person, for each of its ten ways, as its installed release
 * declares them (each way's `person` in its definition). The library sends them on each catalog row as
 * `person`; the server passes them on unchanged.
 */
export const approvedWayWords = {
  "localhost-run": { title: "Temporary address", line: "Free. No account. For a quick test only: pages load slowly, and the address can change or stop working within minutes.", sentenceName: "the temporary address", reader: "The service that provides the temporary address" },
  "tailscale-funnel": { title: "Tailscale · public address", line: "Free account. Keeps the same address.", sentenceName: "Tailscale", reader: "Only this computer" },
  "own-address": { title: "Your own address", line: "Needs a web address you already use.", sentenceName: "your own address", reader: "The server behind your address" },
  "cloudflare-named": { title: "Cloudflare", line: "Needs a domain you own, set up with Cloudflare.", sentenceName: "Cloudflare", reader: "Cloudflare" },
  "ngrok-https-edge": { title: "ngrok", line: "Needs an ngrok account. Check your plan for cost. ngrok shows its own warning page before your sign-in page.", sentenceName: "ngrok", reader: "ngrok" },
  "tunnl-gg": { title: "tunnl.gg", line: "Free. Needs a free tunnl.gg account. Keeps the same address.", sentenceName: "tunnl.gg", reader: "tunnl.gg" },
  "tailscale-private": { title: "Tailscale · your Tailscale network", line: "Anyone your Tailscale network's access rules allow can connect. On a shared network, that can include other people.", sentenceName: "Tailscale", reader: "Only this computer" },
  lan: { title: "Your local network only", line: "Free. Your phone and computer need the same local network.", sentenceName: "your local network", reader: "Anyone on your local network" },
  "ngrok-tls-passthrough": { title: "ngrok encrypted web address", line: "Needs an ngrok account. Check your plan for cost. The connection stays encrypted until it reaches this computer.", sentenceName: "ngrok", reader: "ngrok" },
  "ngrok-tcp-passthrough": { title: "ngrok network address", line: "Needs an ngrok account. Check your plan for cost. Uses an address without a domain name. Whether the connection stays encrypted on the way is not known.", sentenceName: "ngrok", reader: "ngrok, if the connection is not encrypted" },
} as const;

const wayKnown = <T,>(value: T) => ({ known: true as const, value });
const wayUnknown = (reason: string) => ({ known: false as const, reason });

/**
 * A catalog row's words for a person, its `offered` fact and its address stability, in the library's shape.
 * `ngrok-tcp-passthrough` is the one way the library does not offer (detect-only); `localhost-run` is the one
 * whose address can stop within minutes. Spread into a hand-built row; a way with no approved words gets the
 * library's "not declared" answer for each, which lists nothing for it.
 */
export function libraryWayFacts(providerId: string) {
  const words = (approvedWayWords as Record<string, (typeof approvedWayWords)[keyof typeof approvedWayWords]>)[providerId];
  if (!words) {
    const none = wayUnknown("not-declared");
    return { person: { title: none, line: none, sentenceName: none, reader: none }, offered: none, addressStability: none };
  }
  return {
    person: { title: wayKnown<string>(words.title), line: wayKnown<string>(words.line), sentenceName: wayKnown<string>(words.sentenceName), reader: wayKnown<string>(words.reader) },
    offered: wayKnown(providerId !== "ngrok-tcp-passthrough"),
    addressStability: wayKnown<"stable" | "ephemeral">(providerId === "localhost-run" ? "ephemeral" : "stable"),
  };
}
