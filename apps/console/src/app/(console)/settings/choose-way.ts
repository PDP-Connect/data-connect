// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The ways Remote access offers, and which one it selects. A projection of the
// host's catalog: it reads each way's declared reach, availability and
// prerequisites and nothing about the operating system. Every name and line a
// person reads comes from the table below, keyed by the way's id; nothing the
// dependency wrote about a way reaches the page.
import type { DataHome } from "../sources/add/data-home.ts";
import { type Inventory, pickUsage } from "./prepare-remote-access.ts";
import { TEMPORARY_ADDRESS_LABEL, type AddressStability, addressPortNote, serviceName, wayAddressStability, WAY_TEXT } from "./way-text.ts";

type Provider = Inventory["providers"][number];
type Capabilities = Parameters<typeof pickUsage>[1];

export type Missing = { text: string; link?: { label: string; href: string }; cannotRun?: true };
export type WayRow = {
  providerId: string;
  reach: string;
  stability: AddressStability;
  title: string;
  line: string;
  /** True when this computer can run the way now (the radio is enabled). */
  usable: boolean;
  /** What stops the way, in plain words. Null when nothing does. */
  missing: Missing | null;
  /** The way's own note about a port, shown as written, only when its address is known to carry one. */
  portNote: string | null;
};

/** What the list is for. An assistant that runs on the internet cannot use an address that works only on your own devices. */
export type WayScope = { assistantReach?: "internet" };
/** Declared reaches that give an address the internet can open. An own address is a way the person already runs: its reach is not known. */
const INTERNET_REACHES: ReadonlySet<string> = new Set(["internet", "unknown"]);

const tailscaleDownload = "https://tailscale.com/download";
const funnelHelp = "https://tailscale.com/kb/1223/funnel";

/** The way ids this console has words for, in list order. */
export const WAY_IDS: readonly string[] = Object.keys(WAY_TEXT);
/** Offered up front, in this order: the first three entries of the table. */
const FEATURED_IDS: readonly string[] = WAY_IDS.slice(0, 3);

/** Rows meant for development: every usage is detect-only. They never reach the owner. */
const isDevelopmentOnly = (provider: Provider) => {
  const states = Object.values(provider.availability).map((item) => item.state);
  return states.length > 0 && states.every((state) => state === "detect-only");
};

const prerequisiteState = (provider: Provider, id: string) => provider.prerequisites.find((item) => item.id === id)?.state;

type PortObservation = Provider["portInAddress"];
const isKnown = (fact: PortObservation, value: boolean) => fact?.known === true && fact.value === value;

/** The way's own note about a port, when its address is known to carry one. A port chosen as the way starts is not known yet. */
function portNoteOf({ portInAddress, portNote }: Provider): string | null {
  const hasPort = portInAddress?.known === true ? portInAddress.value : undefined;
  return addressPortNote(hasPort, portNote) ?? null;
}

/** True when the way's data says it needs an account and that the account is free. */
const freeAccountOf = (provider: Provider): boolean => isKnown(provider.needsAccount, true) && isKnown(provider.accountFree, true);

/** Put false before true among the ranked ways, leaving every unranked way in its slot. */
function orderRankedWays(providers: Provider[], rank: (item: Provider) => boolean | undefined): Provider[] {
  const ranks = providers.map(rank);
  const ordered = [
    ...providers.filter((_, index) => ranks[index] === false),
    ...providers.filter((_, index) => ranks[index] === true),
  ];
  let next = 0;
  return providers.map((item, index) => ranks[index] === undefined ? item : ordered[next++]!);
}

const isTailscale = (provider: Provider) => provider.providerId.startsWith("tailscale-");

/**
 * A missing prerequisite the owner fixes by typing a token or a value during
 * setup does not block the way: choosing it starts that setup. Other remedies
 * (a link, an administrator step, a kind this console does not know) still block.
 */
function typedDuringSetup(remedy: { kind?: unknown } | null | undefined): boolean {
  return remedy?.kind === "provide-secret" || remedy?.kind === "provide-value";
}

/**
 * What the host reports for Tailscale: `local-setup` is present when the
 * Tailscale app is installed and signed in. A prerequisite the host reports as
 * missing or denied (for example Funnel not allowed) blocks the way.
 */
function blockedStep(provider: Provider): Missing | null {
  if (!isTailscale(provider)) {
    const missing = provider.prerequisites.find(
      (item) => item.state === "denied" || (item.state === "missing" && !typedDuringSetup(item.remedy))
    );
    if (provider.providerId === "ngrok-https-edge" && missing?.id === "guided-setup") {
      const needsToken = prerequisiteState(provider, "credential") === "missing";
      const needsDomain = prerequisiteState(provider, "domain") === "missing";
      if (needsToken && needsDomain) return { text: "Needs an ngrok account token and an ngrok domain." };
      if (needsToken) return { text: "Needs an ngrok account token." };
      if (needsDomain) return { text: "Needs an ngrok domain." };
    }
    return missing ? { text: "This way needs another step before it can work." } : null;
  }
  const local = prerequisiteState(provider, "local-setup");
  if (local !== "present" && local !== "unknown") {
    return { text: "Needs the Tailscale app, signed in.", link: { label: "Get Tailscale", href: tailscaleDownload } };
  }
  if (provider.prerequisites.some((item) => item.state === "denied" || item.state === "missing")) {
    return provider.providerId === "tailscale-funnel"
      ? { text: "Your account needs another step before this address can work.", link: { label: "View the account steps", href: funnelHelp } }
      : { text: "Your Tailscale account needs another step before this works." };
  }
  return null;
}

/**
 * Ways whose own setup ended blocked on a step only an administrator can do,
 * by provider id. The console learns this from the setup, not the catalog.
 */
export type Blocks = Readonly<Record<string, Missing>>;

/** The one setup outcome that demotes a way: Tailscale Funnel not allowed on this node. */
export const funnelPolicyActionId = "tailscale-funnel-policy";

/** What the owner reads for a Funnel setup blocked on the administrator step. */
export function funnelPolicyBlock(href: string | undefined): Missing {
  const url = href ? URL.parse(href) : null;
  const safe = url?.protocol === "https:" && !url.username && !url.password ? url.href : funnelHelp;
  return {
    text: "An administrator needs to allow this address on the computer.",
    link: { label: "Open Tailscale access controls", href: safe },
  };
}

function missingFor(provider: Provider, capabilities: Capabilities, blocks: Blocks = {}, home: DataHome = "desktop"): Missing | null {
  if (provider.configuration.known === false) return { text: "Earlier setup needs attention." };
  const blocked = blocks[provider.providerId];
  if (blocked) return blocked;
  const step = blockedStep(provider);
  if (step) return step;
  if (pickUsage(provider, capabilities) !== null) return null;
  const host = home === "desktop" ? "this computer" : "this server";
  if (provider.providerId.startsWith("ngrok-") && Object.values(provider.availability).some(item => item.reason === "not-installed")) return { text: `Install ngrok on ${host} before choosing this way.` };
  return { text: `Can't run on ${host}.`, cannotRun: true };
}

/**
 * True when the way can no longer be used: the host says it is not available,
 * a prerequisite is denied or missing with no remedy, or its setup ended blocked. A
 * prerequisite the host cannot read right now (`unknown`, for example while an
 * app restarts) does not count, so a pinned way survives a short gap.
 */
export function wayUnusable(provider: Provider, capabilities: Capabilities, blocks: Blocks = {}): boolean {
  return missingFor(provider, capabilities, blocks) !== null;
}

/**
 * Every way this console has words for, for the assistant being connected, in list order, not by readiness.
 * For an assistant on the internet a way whose address can stop within minutes goes last: the assistant
 * keeps the address it was given. For that assistant a ready way whose address has no port also comes
 * before a ready one whose address has a port.
 */
function listedProviders(inventory: Inventory, scope: WayScope, ready: (item: Provider) => boolean): Provider[] {
  const forAssistant = scope.assistantReach === "internet";
  const listed = inventory.providers
    .filter((item) => !isDevelopmentOnly(item) && Object.hasOwn(WAY_TEXT, item.providerId))
    .filter((item) => !forAssistant || INTERNET_REACHES.has(item.reach))
    .sort((a, b) => WAY_IDS.indexOf(a.providerId) - WAY_IDS.indexOf(b.providerId));
  if (!forAssistant) return listed;
  const lastingFirst = orderRankedWays(listed, (item) => wayAddressStability(item) === "ephemeral");
  return orderRankedWays(lastingFirst, (item) => {
    if (wayAddressStability(item) === "stable" && item.portInAddress?.known === true && ready(item)) {
      return item.portInAddress.value;
    }
    return undefined;
  });
}

/**
 * The way selected when the page opens: the first listed way this computer can finish now, with every
 * prerequisite readable, whose address stays the same (by the way's own data). Only when none is ready, the first ready way, which is then one
 * whose address changes. Readiness never reorders the list. For an assistant on the internet it is never
 * a way whose address changes: only a way that keeps the same address, and none when no such way is ready.
 */
export function recommendedWay(
  inventory: Inventory,
  capabilities: Capabilities,
  blocks: Blocks = {},
  scope: WayScope = {}
): Provider | undefined {
  const ready = (item: Provider) => missingFor(item, capabilities, blocks) === null;
  const usable = listedProviders(inventory, scope, ready).filter(ready);
  // A way whose prerequisite the host cannot read right now (for example Tailscale not running) may still be
  // chosen by hand, but is not the default: nothing says this computer can run it.
  const lasting = usable.find((item) => wayAddressStability(item) === "stable" && item.prerequisites.every((need) => need.state !== "unknown"));
  return scope.assistantReach === "internet" ? lasting : lasting ?? usable[0];
}

export function wayRow(
  provider: Provider,
  capabilities: Capabilities,
  blocks: Blocks = {},
  home: DataHome = "desktop",
  assistant = "your assistant",
  scope: WayScope = {}
): WayRow {
  const text = WAY_TEXT[provider.providerId];
  const missing = missingFor(provider, capabilities, blocks, home);
  const stability = wayAddressStability(provider);
  const own = ((scope.assistantReach === "internet" && text?.assistantLine) || text?.line || "").replaceAll("{assistant}", assistant);
  return {
    providerId: provider.providerId,
    reach: provider.reach,
    stability,
    title: text?.title ?? "",
    line: stability === "ephemeral" && own ? `${own} ${TEMPORARY_ADDRESS_LABEL}` : own,
    usable: missing === null,
    missing,
    portNote: portNoteOf(provider),
  };
}

/**
 * The ways to show: three up front, then the rest under "More ways" ("Other ways" for an assistant). Both
 * keep the list's order. A way that cannot run on this computer is not listed, and for an internet
 * assistant neither is a way that reaches only your own devices. For an internet assistant the
 * temporary address is never up front: it is the last of the other ways.
 */
export function wayList(
  inventory: Inventory,
  capabilities: Capabilities,
  options: { blocks?: Blocks; home?: DataHome; assistant?: string } & WayScope = {}
): { featured: WayRow[]; more: WayRow[] } {
  const ready = (item: Provider) => missingFor(item, capabilities, options.blocks ?? {}) === null;
  const rows = listedProviders(inventory, options, ready)
    .map((item) => wayRow(item, capabilities, options.blocks ?? {}, options.home ?? "desktop", options.assistant, options))
    .filter((row) => !row.missing?.cannotRun);
  if (options.assistantReach === "internet") {
    const firstTemporary = rows.findIndex((row) => row.stability === "ephemeral");
    const featuredCount = firstTemporary === -1 ? FEATURED_IDS.length : Math.min(firstTemporary, FEATURED_IDS.length);
    return { featured: rows.slice(0, featuredCount), more: rows.slice(featuredCount) };
  }
  return {
    featured: rows.filter((row) => FEATURED_IDS.includes(row.providerId)),
    more: rows.filter((row) => !FEATURED_IDS.includes(row.providerId)),
  };
}

/**
 * For an assistant on the internet: the first way in the list that keeps its address and is not ready yet,
 * by name, and whether its data says it needs an account that is free; null when the list has none.
 */
export function lastingWayToSetUp(
  inventory: Inventory,
  capabilities: Capabilities,
  options: { blocks?: Blocks; home?: DataHome; assistant?: string } = {}
): { name: string; freeAccount: boolean } | null {
  const { featured, more } = wayList(inventory, capabilities, { ...options, assistantReach: "internet" });
  const row = [...featured, ...more].find((item) => item.stability === "stable" && !item.usable);
  const provider = row ? inventory.providers.find((item) => item.providerId === row.providerId) : undefined;
  return row && provider ? { name: serviceName(row.providerId), freeAccount: freeAccountOf(provider) } : null;
}
