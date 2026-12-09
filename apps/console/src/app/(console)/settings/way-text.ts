// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The only words a person reads for a way to reach this computer, keyed by the way's id. Nothing the
// dependency wrote about a way (its label, its needs, its description) reaches the page; those stay
// in Technical details.

import type { Observation } from "@tnunamak/gozar";

/** `{assistant}` in a line is the assistant the person is connecting, or "your assistant". */
export type WayText = {
  /** The row's name in the list. */
  title: string;
  /** The row's one line under its name. */
  line: string;
  /** The line when the address is for an assistant on the internet, which keeps the address it was given. Defaults to `line`. */
  assistantLine?: string;
  /** True for a way whose address can stop or change at any time: never the recommended way when a lasting one can run. */
  quickTest?: true;
  /** The way's name inside a sentence, for example "Couldn't reach Tailscale". */
  service: string;
  /** Who may read what passes through, as the subject of a sentence. Defaults to `service`. */
  reader?: string;
};

/**
 * In the order the list shows them. The first three are the ones offered up front, always in this order.
 * A way the dependency declares that has no entry here is not listed; choose-way.test.ts fails until it has one.
 */
export const WAY_TEXT: Readonly<Record<string, WayText>> = {
  "localhost-run": {
    title: "Temporary address",
    line: "Free. No account.",
    quickTest: true,
    service: "Temporary address",
    reader: "The service that provides the temporary address",
  },
  "tailscale-funnel": { title: "Tailscale · public address", line: "Free account. Keeps the same address.", service: "Tailscale" },
  "own-address": { title: "Your own address", line: "Needs a web address you already use.", service: "Your own address" },
  "cloudflare-named": { title: "Cloudflare", line: "Needs a domain you own.", service: "Cloudflare" },
  "ngrok-https-edge": { title: "ngrok", line: "Free. Needs an ngrok account.", service: "ngrok" },
  "tunnl-gg": { title: "Temporary hosted address", line: "Free. Needs a tunnl.gg account.", service: "tunnl.gg" },
  "tailscale-private": {
    title: "Tailscale · your Tailscale network",
    line: "Free. Needs the Tailscale app on your phone and computer. Anyone your Tailscale network's access rules allow can connect. On a shared network, that can include other people.",
    service: "Tailscale",
  },
  lan: { title: "Same Wi-Fi only", line: "Free. Your phone and computer need the same Wi-Fi.", service: "Your Wi-Fi" },
  "ngrok-tls-passthrough": {
    title: "ngrok encrypted web address",
    line: "Needs an ngrok account. Check your plan for cost. The connection stays encrypted until it reaches this computer.",
    service: "ngrok",
  },
  "ngrok-tcp-passthrough": {
    title: "ngrok network address",
    line: "Needs an ngrok account. Check your plan for cost. Uses an address without a domain name. The connection stays encrypted until it reaches this computer.",
    service: "ngrok",
  },
};

/**
 * Said above the list when the address is for an assistant on the internet and no way that keeps the same
 * address is ready on this computer. `assistant` is the assistant's name from the page's own data. `way` is
 * a way in this computer's list that keeps its address and is not ready yet, by name, and whether its data
 * says it needs an account that is free; or null when the list has none, and the second sentence is left out.
 */
export const stableAddressNeeded = (assistant: string, way: { name: string; freeAccount: boolean } | null): string =>
  `${assistant} needs an address that stays the same.${way ? ` One way to get one: ${way.name}${way.freeAccount ? ", with a free account" : ""}.` : ""}`;

/**
 * How long the temporary address lasted when measured: walk 3 (2026-12-09, two runs) saw it stop after about
 * 7 minutes and then after 10 to 12. Change the figure here, and only here, when more runs exist.
 */
const TEMPORARY_ADDRESS_STOPPED_WITHIN = "about ten minutes";

/** Said before the person chooses, and again on the approval card, about a way whose address can stop or change at any time. */
export const TEMPORARY_ADDRESS_LABEL =
  `This address is temporary. In our tests it stopped within ${TEMPORARY_ADDRESS_STOPPED_WITHIN}. Your assistant will need a new address each time. Good for a quick look, not for connecting an assistant you want to keep.`;

export type AddressStability = "stable" | "ephemeral";
type WayAddress = { providerId?: string | null; addressStability?: Observation<AddressStability> };

/** Use the reported address kind when known. Otherwise keep the legacy quick-test answer. */
export function wayAddressStability({ providerId, addressStability }: WayAddress): AddressStability {
  if (addressStability?.known === true) return addressStability.value;
  return providerId && WAY_TEXT[providerId]?.quickTest === true ? "ephemeral" : "stable";
}

/** An unknown port leaves the note undecided. A known port settles whether there is a note. */
export function addressPortNote(hasPort: boolean | undefined, note?: string | null): string | null | undefined {
  if (hasPort === undefined) return undefined;
  return hasPort && note?.trim() ? note : null;
}

/** The way's name inside a sentence. A way with no text of ours is "the service", never the dependency's own label. */
export const serviceName = (providerId: string): string => WAY_TEXT[providerId]?.service ?? "the service";
/** The way's name in the list, or null when this console has no words for it. */
export const wayTitle = (providerId: string): string | null => WAY_TEXT[providerId]?.title ?? null;
/** The way's name where a capital starts it (a heading, the start of a sentence). A way with no text of ours is "The service". */
export const serviceHeading = (providerId: string): string => WAY_TEXT[providerId]?.service ?? "The service";
/** Who may read what passes through, as the subject of a sentence. */
export const readerName = (providerId: string): string => WAY_TEXT[providerId]?.reader ?? serviceHeading(providerId);

export const SETUP_APPROVAL_DETAILS = "Everything this approval covers";
export const PARTIAL_SETUP_APPROVAL_DETAILS = "What is known so far about this approval";
export const READER_UNSTATED = "This way does not say who can read what passes through.";
export const SETUP_INPUT_SOURCE = "Where to get it";
export const TRAFFIC_READERS_LABEL = "Who can read the traffic";
