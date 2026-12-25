// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  approvalAppName,
  unknownAppName,
  formatConnectorNameForDisplay,
  formatRelative,
  humanizeFieldLabel,
  type SourceDisplayInput,
} from "@pdpp/display";
import { personDay } from "../history/day-cut.ts";
import { requestIdentityUnreadable } from "./request-identity.ts";
import type { PersonDateSettings } from "../history/person-date-context.tsx";
import { connectionDisplayName } from "../lib/connection-display-name.ts";
import { newestFirst, newestRead } from "../lib/newest-read.ts";
import {
  appAccessConnectorKey,
  canonicalAppAccessSource,
  connectorDisplayNamesFromManifests,
  joinAppAccessApprovals,
  joinAppAccessKinds,
  mergeAppAccessSources,
  setAppAccessKinds,
} from "pdpp-reference-implementation/app-access";
import { isInternalOwnerClient } from "pdpp-reference-implementation/reference-local-defaults";
import type { AccessEndingGrant, GrantPackageChild, GrantSummary, OwnerIssuedClient } from "../lib/ref-client.ts";
import { type StatedLimit, statedLimits } from "./ending-disposition.ts";

import { verifiedPresentationIdentity } from "./app-presentation.ts";
import type { KindLimits } from "../../../components/consent-screen/limit-summary.ts";
import { compareNames } from "@pdpp/display/plain-words";

export interface AppAccess {
  offset?: number;
  clientIds: string[];
  presentationIdentity?: string;
  setUpOnServer?: boolean;
  returnsToThisComputer?: boolean;
  /** This group is a list of local sign-ins, not a verified identity: removing it lists every sign-in's access first. */
  localSignIns?: boolean;
  expiresAt: string | null;
  grantIds: string[];
  hrefId: string;
  lastRead: string | null;
  /**
   * The newest time one of this person's approvals of the app asked what it can read (a call that reads no records).
   * Null or missing: it made none. `lastRead` is about records only and never moves because of this.
   */
  lastLooked?: string | null;
  name: string;
  /** False when the name shown is a stand-in (a host taken from the app's address, or none), not one the app gave. */
  nameGiven?: boolean;
  /** A waiting request only: false when this request's own identity could not be read, so nothing is claimed about it. */
  identityChecked?: boolean;
  neverRead?: boolean;
  pendingId?: string;
  place: string;
  readsAllSources?: boolean;
  showPlace?: boolean;
  since: string | null;
  sourceAccess: (import("../lib/ref-client.ts").AppAccessSource & {
    name?: string;
    declaredSourceId?: string;
    kindNames?: string[];
    /** The kinds the person limited, in the order of `kindNames`, each with the limits of every approval that allows it. */
    limitedKinds?: { name: string; limits: KindLimits[] }[];
    accountNames?: string[];
    neverRead?: boolean;
    /** The row reads an archived entry: records saved from a data source that was removed. */
    archived?: boolean;
  })[];
  sources: string[];
  sourceCount?: number;
  state: "reading" | "stopped" | "waiting";
  status: string | null;
  stoppedAt: string | null;
  stoppedReason: "removed" | "expired" | null;
  /** The host of the https identity DataConnect fetched and checked for this app, or null when nothing was verified. */
  verifiedHost: string | null;
  /** When all of a verified app's registered web callbacks agree, the place it is registered to return to. */
  registeredReturnHost?: string;
  verified: boolean;
  /** Each registration behind this row, so a row that joins several can show and remove them one by one. */
  connections?: AppConnection[];
  /** An app nobody confirmed that gives the name of a verified app but returns somewhere other than that app's address. */
  sharesName?: boolean;
  /** An app nobody confirmed whose return host is the verified address of another row. */
  returnsToVerifiedOrigin?: boolean;
  /**
   * Every registration behind this row came back to a registered http(s) redirect, so its return host is the place its
   * sign-in is sent. Without it the host is only shown: a client-id host or a custom-scheme label never vouches.
   */
  returnsToRegisteredWebAddress?: boolean;
}

/** One registration of an app: a single client id with the access it holds. */
export interface AppConnection {
  clientId: string;
  /** The grants this registration reads through now. */
  grantIds: string[];
  /** Historical grant IDs are display evidence only, never removal targets. */
  allGrantIds?: string[];
  inForce: boolean;
  lastRead: string | null;
  since: string | null;
  /** The approvals it reads through now, oldest first. Removing the connection ends them all. */
  approvals?: import("../lib/ref-client.ts").AppAccessSource["active_approvals"];
  /** The names of its sources, for display only: two different sources can have the same name. */
  sources: string[];
  /** What each approval it reads through now says about how long it keeps data. */
  limits?: StatedLimit[];
  /** Which sources it reads now, by `appSourceKeys`: ids, never names. */
  sourceKeys: string[];
}

/**
 * The ids that say which data sources an access row covers: the connection ids it names, or, for a row that names
 * none, the canonical source itself. Two different accounts that are shown under one name still have different keys.
 */
export function appSourceKeys(row: Pick<AppAccess["sourceAccess"][number], "all_accounts" | "connection_ids" | "source">): string[] {
  const ids = row.all_accounts ? row.connection_ids ?? [] : row.source.connection_id ? [row.source.connection_id] : row.connection_ids ?? [];
  return ids.length > 0 ? ids.map((id) => `connection:${id}`) : [`source:${JSON.stringify(canonicalAppAccessSource(row.source))}`];
}

/** The connections of this row that can read now; a row that joins several says how many. */
export function appActiveConnections(app: Pick<AppAccess, "connections">): AppConnection[] {
  return (app.connections ?? []).filter((connection) => connection.inForce);
}

/**
 * The origin (scheme, host and port) of the https client ID address the server verified, or null.
 * Only the client ID can prove it: a name or return host the app gave about itself never does, and a
 * generated registration id (cli_…) is not an address, so it never has an origin.
 */
export function verifiedAppOrigin(
  registration: Pick<import("../lib/ref-client.ts").AppAccess, "client_id" | "domain_control_verified">
): string | null {
  if (!registration.domain_control_verified) return null;
  const url = URL.parse(registration.client_id);
  return url && url.protocol === "https:" && !url.username && !url.password ? url.origin : null;
}

/**
 * A host the way every comparison of hosts reads it: lower case, no trailing dot, and no port when it is
 * the https default (443). Another port stays, so `example.test:8443` is not `example.test`. Two spellings
 * of one host ("claude.ai." and "Claude.AI") are the same host; a longer name ("claude.ai.example") is not.
 * What is not a plain host, such as a path or a login, is only trimmed and lower-cased.
 */
export function canonicalHost(host: string): string {
  const trimmed = host.trim().toLowerCase();
  const url = URL.parse(`https://${trimmed}`);
  if (!url || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !url.hostname) {
    return trimmed;
  }
  const name = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
  return url.port ? `${name}:${url.port}` : name;
}

/**
 * Whether a return host is one that many programs can use, so that returning to it says nothing about who the app is.
 * These are never evidence: this computer (`localhost`, `127.x.x.x`, `::1`), a private or link-local address
 * (`10.x`, `172.16-31.x`, `192.168.x`, `169.254.x`, `100.64-127.x`, `fc00::/7`, `fe80::/10`), a name that only has
 * meaning inside a network, and anything that is not a host at all ("this computer", "no address given"). Any local
 * program can listen on such an address, so it proves nothing about which app receives the sign-in. A public host is
 * evidence, because the sign-in goes to whoever runs that host.
 *
 * The local-name test is a SYNTAX rule on the name, nothing more: a single label (no dot) or one of the listed
 * suffixes (`.local`, `.localhost`, `.internal`, `.lan`, `.home.arpa`, `.localdomain`, `.intranet`). It does not look
 * the name up, so a name outside this list that happens to resolve privately is not caught here. Whether a host came
 * from a registered web redirect at all is a separate question, decided by `return_host_from`, not by this function.
 */
export function isSharedReturnHost(host: string): boolean {
  const url = URL.parse(`https://${host.trim()}`);
  if (!url || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !url.hostname) {
    return true;
  }
  const name = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
  if (name.startsWith("[")) {
    // An IPv6 address, as the URL parser writes it: `[::1]`, `[fd00::1]`, `[::ffff:7f00:1]`.
    const groups = name.slice(1, -1).split(":");
    const first = Number.parseInt(groups[0] || "0", 16);
    if (name === "[::1]" || name === "[::]") return true;
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return true;
    if (groups[0] === "" && groups[1] === "" && groups[2]?.toLowerCase() === "ffff" && groups.length >= 5) {
      // IPv4 mapped into IPv6: the address is the one inside.
      const high = Number.parseInt(groups[3] ?? "0", 16);
      const low = Number.parseInt(groups[4] ?? "0", 16);
      return isSharedReturnHost(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
    return false;
  }
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (octets) {
    const [a, b] = [Number(octets[1]), Number(octets[2])];
    return (
      a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    );
  }
  return !name.includes(".") || /\.(local|localhost|internal|lan|home\.arpa|localdomain|intranet)$/.test(name);
}

/** One approval inside an app, with the data sources it covers now. */
export interface AppApproval {
  id: string;
  at: string;
  sourceCount: number;
}

/** The approvals behind a reading app, newest first. Stopped apps have none in force. */
export function appApprovals(app: Pick<AppAccess, "sourceAccess" | "state">, offset: number): AppApproval[] {
  if (app.state !== "reading") return [];
  const byId = new Map<string, AppApproval>();
  for (const row of app.sourceAccess) {
    if (!row.in_force) continue;
    const sourceCount = row.all_accounts ? Math.max(row.connection_ids?.length ?? 0, 1) : 1;
    // A row that does not say which approvals it came from is grouped by its day.
    const from = row.active_approvals?.length ? row.active_approvals : [{ id: personDay(row.first_issued_at, offset), issued_at: row.first_issued_at }];
    for (const { id, issued_at } of from) {
      const known = byId.get(id);
      byId.set(id, {
        id,
        at: known && Date.parse(known.at) <= Date.parse(issued_at) ? known.at : issued_at,
        sourceCount: (known?.sourceCount ?? 0) + sourceCount,
      });
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
}

/** Active permissions can be pinned to one connection or cover several accounts of a service. */
export function appConnectionIds(app: Pick<AppAccess, "sourceAccess">): Set<string> {
  return new Set(app.sourceAccess.filter(row => row.in_force).flatMap(row =>
    row.source.connection_id ? [row.source.connection_id] : row.connection_ids ?? []
  ));
}

/**
 * The apps that can read one data source, from the data the Apps page already loads: each app's in-force
 * sourceAccess rows name their connection, pinned or through connection_ids. Null when the source-name
 * inventory does not hold this connection, so an unknown source shows the normal page, never an empty filter.
 */
export function appsReadingConnection(
  apps: readonly AppAccess[],
  sourceNames: ReadonlyMap<string, string>,
  connectionId: string
): { name: string; apps: AppAccess[] } | null {
  const name = sourceNames.get(connectionId);
  if (name === undefined) return null;
  return {
    name,
    apps: apps.filter(
      (app) =>
        app.state === "reading" &&
        app.sourceAccess.some(
          (row) => row.in_force && (row.source.connection_id === connectionId || row.connection_ids?.includes(connectionId))
        )
    ),
  };
}

export function appSourceNames(app: Pick<AppAccess, "sourceAccess" | "state">): string[] {
  return [...new Set(app.sourceAccess
    .filter(row => app.state !== "reading" || row.in_force)
    .flatMap(row => row.accountNames?.length ? row.accountNames : [row.name || "Data source"]))];
}

/**
 * Current app access with successful local removals applied before refresh. "all" goes with a `grant:` entry for each
 * permission the page showed then, so access given since then is shown as soon as the page has it.
 */
export function deriveAppReadingView(app: Pick<AppAccess, "connections" | "state" | "sourceAccess">, removed: readonly string[]) {
  const removals = new Set(removed);
  const waiting = app.state === "waiting";
  // A source that only a removed connection provided is no longer read: what the app can read is what the connections
  // that remain provide.
  // It is matched by ids, never by the name a source is shown under: two accounts can have the same name. A source
  // stays when a connection that remains reads it, through a grant that is one of the row's grants.
  const removedConnection = (connection: AppConnection) => removals.has(`connection:${connection.clientId}`);
  const remaining = app.connections?.some(removedConnection)
    ? app.connections.filter((connection) => connection.inForce && !removedConnection(connection))
    : null;
  const stillProvided = (row: AppAccess["sourceAccess"][number]) =>
    !remaining ||
    remaining.some(
      (connection) =>
        appSourceKeys(row).some((key) => connection.sourceKeys.includes(key)) &&
        row.active_grant_ids.some((grantId) => connection.grantIds.includes(grantId))
    );
  const endedWithAll = (row: AppAccess["sourceAccess"][number]) =>
    removals.has("all") && row.active_grant_ids.every((id) => removals.has(`grant:${id}`));
  const currentRows = app.state === "reading"
    ? app.sourceAccess.filter(row => row.in_force && !endedWithAll(row) && !removals.has(JSON.stringify(row.source)) && stillProvided(row))
    : [];
  const reading = currentRows.length > 0;
  const stopped = !waiting && !reading;
  return {
    currentRows, reading, stopped,
    showRemoveAll: reading,
    justRemoved: app.state === "reading" && stopped && removed.length > 0,
    /** The last data source it could read went one by one, not through "Remove access". */
    lastSourceRemoved: app.state === "reading" && stopped && removed.length > 0 && !removals.has("all"),
    visibleRows: waiting ? [] : reading ? currentRows : app.sourceAccess,
  };
}

export function appSourceName(
  source: SourceDisplayInput | null | undefined,
  displayNameOrSourceNames?: string | null | ReadonlyMap<string, string>,
): string | null {
  if (!source) {
    return null;
  }
  const name = typeof displayNameOrSourceNames === "string" ? displayNameOrSourceNames.trim() : source.connection_id ? displayNameOrSourceNames?.get(source.connection_id) : undefined;
  if (name) {
    return name;
  }
  const connectorId = source.connector_id ?? source.id;
  const service = formatConnectorNameForDisplay({ connectorId });
  return connectionDisplayName(
    null,
    service === service.toLowerCase() ? humanizeFieldLabel(service) : service,
    connectorId
  );
}

/** The name of the source a listed permission reads, as this app's own rows name it. */
export function endingSourceName(app: Pick<AppAccess, "sourceAccess"> | undefined, grant: Pick<AccessEndingGrant, "grant_id" | "source_id">): string {
  const rows = app?.sourceAccess ?? [];
  const source = rows.find((row) => row.grant_ids.includes(grant.grant_id))
    ?? rows.find((row) => grant.source_id !== null && (row.source.id === grant.source_id || row.declaredSourceId === grant.source_id));
  return (source ? source.name || appSourceName(source.source) : grant.source_id ? appSourceName({ kind: "connector", id: grant.source_id }) : null) || "Data source";
}

export type AppSourceNamer = (source: SourceDisplayInput | null | undefined, sourceNames?: ReadonlyMap<string, string>) => string | null;

export function appSourceNamer(manifests: readonly { connector_id?: string; display_name?: string | null }[]): AppSourceNamer {
  const names = connectorDisplayNamesFromManifests(manifests);
  return (source, sourceNames) => {
    const key = appAccessConnectorKey(source);
    const accountName = source?.connection_id ? sourceNames?.get(source.connection_id) : undefined;
    return appSourceName(source, accountName || (key ? names.get(key) : undefined));
  };
}

export function activePackageAccesses<T extends Pick<GrantPackageChild, "grant_status" | "member_status">>(
  children: readonly T[]
): T[] {
  return children.filter((child) => child.grant_status === "active" && child.member_status === "active");
}

/** Index app display names from grant and owner-client reads by client id. */
export function appNamesByClientId(
  grants: readonly Pick<GrantSummary, "client" | "client_id">[],
  clients: readonly OwnerIssuedClient[] = []
): Map<string, string> {
  const names = new Map<string, string>();
  for (const grant of grants) {
    const name = approvalAppName(grant.client?.client_name, "");
    if (grant.client_id && name) {
      names.set(grant.client_id, name);
    }
  }
  for (const client of clients) {
    const name = approvalAppName(client.client_name, "");
    if (name && !names.has(client.client_id)) {
      names.set(client.client_id, name);
    }
  }
  return names;
}

/** The one name every page uses for an app that did not give a usable name. */
export const UNKNOWN_APP_NAME = unknownAppName;

/** Never turn a return host or client id into the name an app gave. */
export function pendingApprovalAppName(clientName: string | null | undefined, fallback = UNKNOWN_APP_NAME): string {
  return approvalAppName(clientName, fallback);
}

/**
 * The key of the row a registration belongs to. One function decides it for every list of apps.
 * - Verified: the identity document, its https client id. Two documents at one address are two apps.
 * - Unverified with a name whose every redirect is a web address on one host elsewhere: the name together with that
 *   host, so a number of registrations of one app are one row. The same name with another host is a different row, never merged.
 * - Unverified named loopback web returns: name plus registered callback path, ignoring the ephemeral port.
 * - Anything else: the registration's own client id.
 */
function appRowKey(
  registration: Pick<import("../lib/ref-client.ts").AppAccess, "client_id" | "returns_to_this_computer" | "return_host" | "return_host_from" | "loopback_return_path">,
  verified: boolean,
  name: string
): string {
  if (!verified && name && registration.returns_to_this_computer && registration.loopback_return_path) {
    return JSON.stringify(["local-sign-ins", name, registration.loopback_return_path]);
  }
  // Only redirects that all name one web host are evidence of where the sign-in goes. Mixed or ambiguous registrations
  // (loopback beside public, several hosts, a custom scheme) are never merged: each is its own row.
  if (!verified && name && !registration.returns_to_this_computer && registration.return_host && registration.return_host_from === "web_redirect") {
    return JSON.stringify(["unverified", name, canonicalHost(registration.return_host)]);
  }
  return JSON.stringify(["registration", registration.client_id]);
}

/**
 * The key two names are compared by: a normalised-spelling check (NFKC, case-folded, spaces collapsed, zero-width and
 * format characters removed). It does not catch lookalikes written in other scripts (a Cyrillic "а" for a Latin "a"),
 * so it is not a defence against them.
 */
function nameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[\p{Cf}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/** Complete registrations only: access comes from permissions, never event outcomes. */
export function groupGrantAccessByApp(
  registrations: readonly import("../lib/ref-client.ts").AppAccess[],
  now = Date.now(),
  pending: readonly import("../lib/ref-client.ts").PendingApproval[] = [],
  inventory: ReadonlyMap<string, string> | undefined = undefined,
  { archivedSources = new Set<string>(), namePendingSource = appSourceName }: {
    /** Inventory ids that are archived entries: records saved from a removed data source, never a connected one. */
    archivedSources?: ReadonlySet<string>;
    namePendingSource?: AppSourceNamer;
  } = {}
): AppAccess[] {
  const sourceNames = inventory ?? new Map<string, string>();
  const groups = new Map<string, AppAccess>();
  const named = new Set<string>();
  const sourceLabel = (row: AppAccess["sourceAccess"][number]): string => {
    const service = appSourceName(row.source, row.connector_display_name) ?? "Data source";
    return row.all_accounts
      ? `All ${service} accounts`
      : sourceNames.get(row.source.connection_id ?? "") || service;
  };
  for (const registration of registrations) {
    // The console and the owner key are the person's own, not apps: no list of apps has them.
    if (isInternalOwnerClient(registration.client_id)) continue;
    const suppliedName = registration.client_name?.trim() ?? "";
    const name = registration.client_name_source === "client_id" && suppliedName === registration.client_id
      ? "" : suppliedName;
    const place = registration.returns_to_this_computer && registration.return_host_from !== "client_id"
      ? "this computer"
      : registration.return_host && registration.return_host_from === "web_redirect" ? canonicalHost(registration.return_host) : "no address given";
    // A name made from the client id's host is a stand-in: it is shown, but it is not a name the app gave.
    const nameGiven = name !== "" && registration.client_name_source !== "client_id";
    const origin = verifiedAppOrigin(registration);
    const verifiedHost = origin ? canonicalHost(new URL(origin).host) : null;
    const key = appRowKey(registration, origin !== null, name);
    const presentationIdentity = verifiedPresentationIdentity(origin, name, registration.returns_to_this_computer === true);
    let app = groups.get(key);
    if (!app) {
      app = {
        clientIds: [],
        grantIds: [],
        hrefId: "",
        lastRead: null,
        name: pendingApprovalAppName(name, verifiedHost ?? (place === "no address given" ? UNKNOWN_APP_NAME : place)),
        nameGiven,
        place: verifiedHost ?? place,
        verified: verifiedHost !== null,
        verifiedHost,
        ...(verifiedHost && registration.return_host_from === "web_redirect" && place !== "no address given" ? { registeredReturnHost: place } : {}),
        ...(presentationIdentity ? { presentationIdentity } : {}),
        returnsToThisComputer: registration.returns_to_this_computer === true,
        localSignIns: !origin && Boolean(name && registration.returns_to_this_computer && registration.loopback_return_path),
        sources: [],
        sourceAccess: [],
        since: null,
        expiresAt: null,
        stoppedAt: null,
        stoppedReason: null,
        state: "stopped",
        status: "Removed",
      };
      groups.set(key, app);
      if (name) named.add(key);
    }
    app.clientIds.push(registration.client_id);
    app.nameGiven = (app.nameGiven ?? true) && nameGiven;
    app.returnsToRegisteredWebAddress = (app.returnsToRegisteredWebAddress ?? true) && registration.return_host_from === "web_redirect";
    const rowSurvives = (row: AppAccess["sourceAccess"][number]): boolean => {
      if (!inventory) return true;
      const ids = row.all_accounts ? row.connection_ids ?? [] : row.source.connection_id ? [row.source.connection_id] : [];
      return ids.length === 0 ? !row.all_accounts && row.in_force : ids.some((id) => sourceNames.has(id));
    };
    const live = registration.sources.filter((row) =>
      row.in_force && (!row.expires_at || Date.parse(row.expires_at) > now) && rowSurvives(row as AppAccess["sourceAccess"][number]));
    const approvals = joinAppAccessApprovals(...live.map((row) => row.active_approvals));
    // The first approval in force. An older one that ended is not what this connection reads through, or what its removal ends.
    const issued = approvals[0]?.issued_at ?? (live.length ? live : registration.sources).map((row) => row.first_issued_at).sort()[0] ?? null;
    (app.connections ??= []).push({
      clientId: registration.client_id,
      grantIds: [...new Set(live.flatMap((row) => row.active_grant_ids))],
      allGrantIds: [...new Set(registration.sources.flatMap((row) => row.grant_ids))],
      inForce: live.length > 0,
      lastRead: newestRead(registration.sources.map((row) => row.last_read_at), (value) => value, now)?.at ?? null,
      since: issued,
      approvals,
      sources: [...new Set(live.map((row) => sourceLabel(row as AppAccess["sourceAccess"][number])))],
      limits: live.flatMap((row) => statedLimits(sourceLabel(row as AppAccess["sourceAccess"][number]), row)),
      sourceKeys: [...new Set(live.flatMap((row) => appSourceKeys(row as AppAccess["sourceAccess"][number])))],
    });
    for (const row of registration.sources) {
      const inForce = row.in_force && (!row.expires_at || Date.parse(row.expires_at) > now);
      const source = canonicalAppAccessSource(row.source);
      const identity = JSON.stringify(source);
      const previous = app.sourceAccess.find((item) => JSON.stringify(item.source) === identity);
      if (previous) {
        const wasInForce = previous.in_force;
        previous.in_force ||= inForce;
        previous.connector_display_name ??= row.connector_display_name;
        // Only grants in force say what the app can read now; a stopped one adds nothing to an active one.
        if (inForce || !wasInForce) setAppAccessKinds(previous, inForce && !wasInForce ? row : joinAppAccessKinds(previous, row));
        // The same rule decides the accounts: a record in force widens or narrows what the app can read now,
        // a stopped one adds nothing to an active one, and two of the same kind combine.
        if (!wasInForce && inForce) {
          previous.all_accounts = row.all_accounts;
          previous.connection_ids = row.connection_ids ? [...row.connection_ids] : undefined;
        } else if (!(wasInForce && !inForce)) {
          if (previous.all_accounts || row.all_accounts) previous.all_accounts = true;
          else previous.all_accounts ??= row.all_accounts;
          if (previous.connection_ids || row.connection_ids) {
            previous.connection_ids = [...new Set([...(previous.connection_ids ?? []), ...(row.connection_ids ?? [])])];
          }
        }
        previous.grant_ids = [...new Set([...previous.grant_ids, ...row.grant_ids])];
        previous.active_grant_ids = [
          ...new Set([...previous.active_grant_ids, ...(inForce ? row.active_grant_ids : [])]),
        ];
        previous.package_ids = [...new Set([...previous.package_ids, ...row.package_ids])];
        if (inForce && row.active_approvals) previous.active_approvals = joinAppAccessApprovals(previous.active_approvals, row.active_approvals);
        if (row.first_issued_at < previous.first_issued_at) {
          previous.first_issued_at = row.first_issued_at;
        }
        previous.last_read_at = newestRead([previous.last_read_at, row.last_read_at], (value) => value, now)?.at ?? null;
        if (row.stopped_at && (!previous.stopped_at || row.stopped_at > previous.stopped_at)) {
          previous.stopped_at = row.stopped_at;
          previous.stopped_reason = row.stopped_reason;
        }
        if (inForce) {
          if (row.short_lived && (!wasInForce || previous.short_lived)) previous.short_lived = true;
          else delete previous.short_lived;
          previous.expires_at = wasInForce
            ? previous.expires_at && row.expires_at
              ? previous.expires_at > row.expires_at
                ? previous.expires_at
                : row.expires_at
              : null
            : row.expires_at;
        }
      } else {
        app.sourceAccess.push({
          ...row,
          source,
          in_force: inForce,
          kinds: [...row.kinds],
          grant_ids: [...row.grant_ids],
          active_grant_ids: inForce ? [...row.active_grant_ids] : [],
          active_approvals: inForce ? row.active_approvals : undefined,
          package_ids: [...row.package_ids],
          // A read after now is not a read, whether this row stands alone or is merged into by a later one.
          last_read_at: newestRead([row.last_read_at], (value) => value, now)?.at ?? null,
        });
      }
      app.grantIds = [...new Set([...app.grantIds, ...row.grant_ids])];
    }
  }
  for (const app of groups.values()) {
    const current = app.sourceAccess.filter((source) => source.in_force);
    app.hrefId = app.grantIds[0] || app.clientIds[0] || "";
    app.state = current.length ? "reading" : "stopped";
    app.status = current.length ? null : "Removed";
    const connections = appConnectionIds(app);
    const connectedSources = [...sourceNames.keys()].filter(id => !archivedSources.has(id));
    app.readsAllSources = connectedSources.length > 0 && connectedSources.every(id => connections.has(id));
    if (inventory) {
      const expanded = app.sourceAccess.flatMap(row => {
        const ids = row.all_accounts ? (row.connection_ids ?? []).filter(id => sourceNames.has(id)) : [];
        if (!ids.length) {
          return !row.all_accounts && (row.source.connection_id ? sourceNames.has(row.source.connection_id) : row.in_force) ? [row] : [];
        }
        return ids.map(id => ({ ...row, all_accounts: false, connection_ids: [id], source: { ...row.source, connection_id: id } }));
      });
      let rows: AppAccess["sourceAccess"] = mergeAppAccessSources(expanded.filter(row => app.state !== "reading" || row.in_force));
      if (!app.readsAllSources) {
        for (const wide of app.sourceAccess.filter(row => row.all_accounts && (app.state !== "reading" || row.in_force))) {
          const ids = (wide.connection_ids ?? []).filter(id => sourceNames.has(id));
          if (ids.length < 2) { continue; }
          const accounts = rows.filter(row => ids.includes(row.source.connection_id || ""));
          const [combined] = mergeAppAccessSources(accounts.map(row => ({...row, source: {...wide.source, connection_id: null}})));
          if (!combined) { continue; }
          rows = rows.filter(row => !ids.includes(row.source.connection_id || ""));
          rows.push({
            ...combined, all_accounts: true, connection_ids: ids,
            accountNames: [...new Set(ids.flatMap(id => sourceNames.get(id) ?? []))],
            name: `All ${appSourceName(wide.source)} accounts`,
          });
        }
      }
      app.sourceAccess = rows;
      app.sourceCount = [...appConnectionIds(app)].filter(id => inventory.has(id)).length +
        rows.filter(row => row.in_force && !row.all_accounts && !row.source.connection_id).length;
      if (app.state === "reading" && !rows.some((row) => row.in_force)) {
        // Every in-force source was dropped by the inventory (removed): no current read remains.
        app.state = "stopped";
        app.status = "Removed";
      }
    }
    for (const row of app.sourceAccess) {
      row.name = sourceLabel(row);
      row.archived = archivedSources.has(row.source.connection_id ?? "");
    }
    // Time labels come from the rows that survived the inventory filter above, so a dropped removed source cannot shift them.
    const surviving = app.sourceAccess.filter((source) => source.in_force);
    const visible = surviving.length ? surviving : app.sourceAccess;
    app.sources = appSourceNames(app);
    app.since = visible.map((row) => row.active_approvals?.[0]?.issued_at ?? row.first_issued_at).sort()[0] || null;
    app.lastRead = newestRead(visible, (row) => row.last_read_at, now)?.at ?? null;
    app.expiresAt =
      app.state === "reading" && surviving.every((row) => row.expires_at)
        ? surviving
            .map((row) => row.expires_at as string)
            .sort()
            .at(-1) || null
        : null;
    const stopped = app.sourceAccess
      .filter((row) => row.stopped_at)
      .sort((a, b) => (b.stopped_at || "").localeCompare(a.stopped_at || ""))[0];
    app.stoppedAt = stopped?.stopped_at || null;
    app.stoppedReason =
      stopped?.stopped_reason ||
      (app.sourceAccess.some((row) => row.expires_at && Date.parse(row.expires_at) <= now) ? "expired" : "removed");
  }
  const verifiedApps = [...groups.values()].filter((other) => other.verified);
  for (const [key, app] of groups) {
    const appName = nameKey(app.name);
    app.showPlace = [...groups.values()].some((other) => other !== app && nameKey(other.name) === appName);
    // Only an app nobody confirmed can pass for a verified one by the name it gave. It does when it returns somewhere
    // other than the verified app's address; returning to that address is not a reason to doubt it.
    const sameName = verifiedApps.filter((other) => nameKey(other.name) === appName);
    // One predicate for both: a verified app of this name that is reading now and sits at this address. Another
    // verified app at the same address, or a stopped one of this name, vouches for nothing. And the address is only
    // evidence when it is where the sign-in is actually sent and nobody else can be there: the host must come from a
    // registered http(s) redirect (an older registration with none only has the host its client id spells, and a custom
    // scheme's label is no machine; both are shown, never trusted), and it must be a public host (see
    // `isSharedReturnHost`), not a loopback, private or unreadable address. The name and the verified app matching is
    // not enough without both.
    const vouchedFor =
      !app.returnsToThisComputer &&
      app.returnsToRegisteredWebAddress === true &&
      !isSharedReturnHost(app.place) &&
      sameName.some((other) => other.state === "reading" && other.verifiedHost === app.place);
    app.returnsToVerifiedOrigin = !app.verified && vouchedFor;
    // Only the qualified local sign-in group (every redirect loopback, one path) is exempt from the internet-host warning.
    // It stays unconfirmed. A registration that mixes loopback and web callbacks keeps the warning.
    app.sharesName = !app.verified && !app.localSignIns && named.has(key) && sameName.length > 0 && !vouchedFor;
  }
  const waiting = pending.map((request): AppAccess => {
    const known = [...groups.values()].find((app) => app.clientIds.includes(request.client_id || ""));
    return {
      clientIds: request.client_id ? [request.client_id] : [],
      grantIds: [],
      hrefId: request.approval_id,
      // This request's own details first. Only when they could not be read, the last name an app really gave: never a stand-in.
      name: pendingApprovalAppName(request.client ? request.client.display_name : known?.nameGiven ? known.name : null),
      nameGiven: request.client ? Boolean(request.client.display_name?.trim()) : known?.nameGiven === true,
      identityChecked: !requestIdentityUnreadable(request),
      place: request.client?.return_host ?? "no address given",
      verified: Boolean(request.client?.verified_domain),
      verifiedHost: request.client?.verified_domain ?? null,
      setUpOnServer: request.client?.set_up_on_server === true,
      sources: request.grant_preview?.source ? [namePendingSource(request.grant_preview.source) || "your data"] : [],
      sourceAccess: [],
      since: request.created_at,
      expiresAt: null,
      lastRead: null,
      stoppedAt: null,
      stoppedReason: null,
      state: "waiting",
      status: "Waiting for you",
      pendingId: request.approval_id,
    };
  });
  return [
    ...waiting,
    ...[...groups.values()].sort(
      (a, b) => newestFirst(a.lastRead, b.lastRead) || compareNames(a.name, b.name)
    ),
  ];
}

export function formatAppLastRead(value: string | null, now: number, person: PersonDateSettings): string {
  if (!value) {
    return "Has not read anything yet";
  }
  return formatRelative(value, now, person);
}
