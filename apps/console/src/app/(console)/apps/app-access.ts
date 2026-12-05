// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  approvalAppName,
  formatConnectorNameForDisplay,
  formatRelative,
  humanizeFieldLabel,
  type SourceDisplayInput,
} from "@pdpp/display";
import { personDay } from "../history/day-cut.ts";
import { connectionDisplayName } from "../lib/connection-display-name.ts";
import { newestFirst, newestRead } from "../lib/newest-read.ts";
import {
  appAccessConnectorKey,
  canonicalAppAccessSource,
  connectorDisplayNamesFromManifests,
  mergeAppAccessSources,
} from "pdpp-reference-implementation/app-access";
import { LEGACY_POLYFILL_OWNER_CLIENT_ID, LEGACY_POLYFILL_OWNER_KEY_LABEL } from "pdpp-reference-implementation/reference-local-defaults";
import type { GrantPackageChild, GrantSummary, OwnerIssuedClient } from "../lib/ref-client.ts";

export interface AppAccess {
  offset?: number;
  clientIds: string[];
  expiresAt: string | null;
  grantIds: string[];
  hrefId: string;
  lastRead: string | null;
  name: string;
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
    accountNames?: string[];
    neverRead?: boolean;
  })[];
  sources: string[];
  sourceCount?: number;
  state: "reading" | "stopped" | "waiting";
  status: string | null;
  stoppedAt: string | null;
  stoppedReason: "removed" | "expired" | null;
  /** The host of the https identity DataConnect fetched and checked for this app, or null when nothing was verified. */
  verifiedHost: string | null;
  verified: boolean;
  /** Each registration behind this row, so a row that joins several can show and remove them one by one. */
  connections?: AppConnection[];
  /** An app nobody confirmed that gives the name of a verified app but returns somewhere other than that app's address. */
  sharesName?: boolean;
  /** An app nobody confirmed whose return host is the verified address of another row. */
  returnsToVerifiedOrigin?: boolean;
}

/** One registration of an app: a single client id with the access it holds. */
export interface AppConnection {
  clientId: string;
  inForce: boolean;
  lastRead: string | null;
  since: string | null;
  sources: string[];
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

/** One approval inside an app: the data sources the person first allowed on one day. */
export interface AppApproval {
  day: string;
  sourceCount: number;
}

/** The approvals behind a reading app, newest first. Stopped apps have none in force. */
export function appApprovals(app: Pick<AppAccess, "sourceAccess" | "state">, offset: number): AppApproval[] {
  if (app.state !== "reading") return [];
  const byDay = new Map<string, number>();
  for (const row of app.sourceAccess) {
    if (!row.in_force) continue;
    const day = personDay(row.first_issued_at, offset);
    byDay.set(day, (byDay.get(day) ?? 0) + (row.all_accounts ? Math.max(row.connection_ids?.length ?? 0, 1) : 1));
  }
  return [...byDay].map(([day, sourceCount]) => ({ day, sourceCount })).sort((a, b) => b.day.localeCompare(a.day));
}

/** Active permissions can be pinned to one connection or cover several accounts of a service. */
export function appConnectionIds(app: Pick<AppAccess, "sourceAccess">): Set<string> {
  return new Set(app.sourceAccess.filter(row => row.in_force).flatMap(row =>
    row.source.connection_id ? [row.source.connection_id] : row.connection_ids ?? []
  ));
}

export function appSourceNames(app: Pick<AppAccess, "sourceAccess" | "state">): string[] {
  return [...new Set(app.sourceAccess
    .filter(row => app.state !== "reading" || row.in_force)
    .flatMap(row => row.accountNames?.length ? row.accountNames : [row.name || "Data source"]))];
}

/** Current app access with successful local removals applied before refresh. */
export function deriveAppReadingView(app: Pick<AppAccess, "connections" | "state" | "sourceAccess">, removed: readonly string[]) {
  const removals = new Set(removed);
  const waiting = app.state === "waiting";
  // A source that only a removed connection provided is no longer read: what the app can read is what the connections
  // that remain provide.
  const removedConnection = (connection: AppConnection) => removals.has(`connection:${connection.clientId}`);
  const providedByRemaining = app.connections?.some(removedConnection)
    ? new Set(app.connections.filter((connection) => connection.inForce && !removedConnection(connection)).flatMap((connection) => connection.sources))
    : null;
  const stillProvided = (row: AppAccess["sourceAccess"][number]) =>
    !providedByRemaining ||
    providedByRemaining.has(row.name ?? "") ||
    (row.accountNames ?? []).some((name) => providedByRemaining.has(name));
  const currentRows = app.state === "reading" && !removals.has("all")
    ? app.sourceAccess.filter(row => row.in_force && !removals.has(JSON.stringify(row.source)) && stillProvided(row))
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
export const UNKNOWN_APP_NAME = "An app that gave no name";

/** Never turn a return host or client id into the name an app gave. */
export function pendingApprovalAppName(clientName: string | null | undefined, fallback = UNKNOWN_APP_NAME): string {
  return approvalAppName(clientName, fallback);
}

/**
 * The key of the row a registration belongs to. One function decides it for every list of apps.
 * - Verified: the identity document, its https client id. Two documents at one address are two apps.
 * - Unverified with a name and a return host elsewhere: the name together with that host, so a number of
 *   registrations of one app are one row. The same name with another host is a different row, never merged.
 * - Anything else, including no return host or a return to this computer: the registration's own client id.
 */
function appRowKey(
  registration: Pick<import("../lib/ref-client.ts").AppAccess, "client_id" | "returns_to_this_computer" | "return_host">,
  verified: boolean,
  name: string
): string {
  if (!verified && name && !registration.returns_to_this_computer && registration.return_host) {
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
  { includeOwnerKey = false, namePendingSource = appSourceName }: {
    includeOwnerKey?: boolean;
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
    const ownerKey = registration.client_id === LEGACY_POLYFILL_OWNER_CLIENT_ID;
    if (ownerKey && !includeOwnerKey) continue;
    const suppliedName = registration.client_name.trim();
    const name = ownerKey ? LEGACY_POLYFILL_OWNER_KEY_LABEL
      : registration.client_name_source === "client_id" && suppliedName === registration.client_id
        ? "" : suppliedName;
    const place = registration.returns_to_this_computer
      ? "this computer"
      : registration.return_host ? canonicalHost(registration.return_host) : "no address given";
    const origin = ownerKey ? null : verifiedAppOrigin(registration);
    const verifiedHost = origin ? canonicalHost(new URL(origin).host) : null;
    const key = appRowKey(registration, origin !== null, name);
    let app = groups.get(key);
    if (!app) {
      app = {
        clientIds: [],
        grantIds: [],
        hrefId: "",
        lastRead: null,
        name: pendingApprovalAppName(name, verifiedHost ?? (place === "no address given" ? UNKNOWN_APP_NAME : place)),
        place: verifiedHost ?? place,
        verified: verifiedHost !== null,
        verifiedHost,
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
    const rowSurvives = (row: AppAccess["sourceAccess"][number]): boolean => {
      if (!inventory) return true;
      const ids = row.all_accounts ? row.connection_ids ?? [] : row.source.connection_id ? [row.source.connection_id] : [];
      return ids.length === 0 ? !row.all_accounts && row.in_force : ids.some((id) => sourceNames.has(id));
    };
    const live = registration.sources.filter((row) =>
      row.in_force && (!row.expires_at || Date.parse(row.expires_at) > now) && rowSurvives(row as AppAccess["sourceAccess"][number]));
    const issued = registration.sources.map((row) => row.first_issued_at).sort()[0] ?? null;
    (app.connections ??= []).push({
      clientId: registration.client_id,
      inForce: live.length > 0,
      lastRead: newestRead(registration.sources.map((row) => row.last_read_at), (value) => value, now)?.at ?? null,
      since: issued,
      sources: [...new Set(live.map((row) => sourceLabel(row as AppAccess["sourceAccess"][number])))],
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
        previous.kinds = wasInForce && !inForce ? previous.kinds
          : !wasInForce && inForce ? [...row.kinds]
          : [...new Set([...previous.kinds, ...row.kinds])];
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
    app.readsAllSources =
      sourceNames.size > 0 && [...sourceNames.keys()].every(id => connections.has(id));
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
    }
    // Time labels come from the rows that survived the inventory filter above, so a dropped removed source cannot shift them.
    const surviving = app.sourceAccess.filter((source) => source.in_force);
    const visible = surviving.length ? surviving : app.sourceAccess;
    app.sources = appSourceNames(app);
    app.since = visible.map((row) => row.first_issued_at).sort()[0] || null;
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
    // verified app at the same address, or a stopped one of this name, vouches for nothing.
    const vouchedFor = sameName.some((other) => other.state === "reading" && other.verifiedHost === app.place);
    app.returnsToVerifiedOrigin = !app.verified && vouchedFor;
    app.sharesName = !app.verified && named.has(key) && sameName.length > 0 && !vouchedFor;
  }
  const waiting = pending.map((request): AppAccess => {
    const known = [...groups.values()].find((app) => app.clientIds.includes(request.client_id || ""));
    return {
      clientIds: request.client_id ? [request.client_id] : [],
      grantIds: [],
      hrefId: request.approval_id,
      name: pendingApprovalAppName(request.client ? request.client.display_name : known?.name),
      place: (request.client?.return_host ? canonicalHost(request.client.return_host) : request.client ? null : known?.place) || "no address given",
      verified: request.client ? Boolean(request.client.verified_domain) : known?.verified || false,
      verifiedHost: (request.client ? request.client.verified_domain && canonicalHost(request.client.verified_domain) : known?.verifiedHost) || null,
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
      (a, b) => newestFirst(a.lastRead, b.lastRead) || a.name.localeCompare(b.name)
    ),
  ];
}

export function formatAppLastRead(value: string | null, now = Date.now()): string {
  if (!value) {
    return "Has not read anything yet";
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Time not available" : formatRelative(date, now);
}
