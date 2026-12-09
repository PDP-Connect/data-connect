// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The relay library's words for its ways, as approved. Pure data: tests and the practice pages build catalog rows from it.

/**
 * The words the relay library writes for a person, for each of its ten ways, as approved in the
 * R28 words proposal (way-words table). A library that declares them sends them on each catalog row as
 * `person`; the server passes them on unchanged.
 */
export const approvedWayWords = {
  "localhost-run": { title: "Temporary address", line: "Free. No account. For a quick test only: the address can stop working within minutes.", sentenceName: "the temporary address", reader: "The service that provides the temporary address" },
  "tailscale-funnel": { title: "Tailscale · public address", line: "Free account. Keeps the same address.", sentenceName: "Tailscale", reader: "Tailscale" },
  "own-address": { title: "Your own address", line: "Needs a web address you already use.", sentenceName: "your own address", reader: "The server behind your address" },
  "cloudflare-named": { title: "Cloudflare", line: "Needs a domain you own, set up with Cloudflare.", sentenceName: "Cloudflare", reader: "Cloudflare" },
  "ngrok-https-edge": { title: "ngrok", line: "Free. Needs an ngrok account. ngrok shows its own warning page before your sign-in page.", sentenceName: "ngrok", reader: "ngrok" },
  "tunnl-gg": { title: "tunnl.gg", line: "Free. Needs a free tunnl.gg account. Keeps the same address.", sentenceName: "tunnl.gg", reader: "tunnl.gg" },
  "tailscale-private": { title: "Tailscale · your Tailscale network", line: "Free. Needs the Tailscale app on your phone and computer.", sentenceName: "Tailscale", reader: "Tailscale" },
  lan: { title: "Same Wi-Fi only", line: "Free. Your phone and computer need the same Wi-Fi.", sentenceName: "your Wi-Fi", reader: "Anyone on your Wi-Fi" },
  "ngrok-tls-passthrough": { title: "ngrok encrypted web address", line: "Needs an ngrok account. Check your plan for cost. The connection stays encrypted until it reaches this computer.", sentenceName: "ngrok", reader: "ngrok" },
  "ngrok-tcp-passthrough": { title: "ngrok network address", line: "Needs an ngrok account. Check your plan for cost. Uses an address without a domain name. The connection stays encrypted until it reaches this computer.", sentenceName: "ngrok", reader: "ngrok" },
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
