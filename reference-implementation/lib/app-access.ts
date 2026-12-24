// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { canonicalConnectorKey, canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { isThisDeviceHost } from "../server/this-device-host.ts";

export interface AppAccessSourceIdentity {
  kind: "connector" | "provider_native";
  id: string;
  connector_id: string | null;
  connection_id: string | null;
}

export interface AppAccessRetention {
  max_duration: string;
  on_expiry: string | null;
}

/** One set of limits a grant puts on a kind of record. An absent part is not limited. */
export interface AppAccessKindLimit {
  /** The fields the grant allows. A grant that allows every field can still list them all. */
  fields?: string[];
  /** The first moment included, as the grant states it: a day or an instant. */
  since?: string;
  /** The first moment not included. */
  until?: string;
  /** How many specific records the grant names. */
  records?: number;
}

interface AppAccessKinds {
  kinds: string[];
  /** By kind, for the kinds every contributing grant limits. A kind that is missing here has no limit. */
  kind_limits?: Record<string, AppAccessKindLimit[]>;
}

/** One time the owner pressed Allow: a grant package, or a grant outside one. */
export interface AppAccessApproval {
  id: string;
  issued_at: string;
}

export interface AppAccessSource extends AppAccessKinds {
  source: AppAccessSourceIdentity;
  connector_display_name?: string;
  all_accounts?: boolean;
  /** True when every active grant represented here uses the 24-hour access mode. */
  short_lived?: true;
  connection_ids?: string[];
  in_force: boolean;
  /** The first of all its grants, ended ones included. `active_approvals` says what is in force. */
  first_issued_at: string;
  /** The approvals its active grants came from, oldest first. Absent when nothing is in force. */
  active_approvals?: AppAccessApproval[];
  expires_at: string | null;
  /** What the active grants state about keeping data; null is a grant with no limit. Absent when no active grant states one. */
  retention_limits?: (AppAccessRetention | null)[];
  stopped_at: string | null;
  stopped_reason: "removed" | "expired" | null;
  last_read_at: string | null;
  grant_ids: string[];
  active_grant_ids: string[];
  package_ids: string[];
}

export interface AppAccess {
  client_id: string;
  client_name: string;
  client_name_source?: "registration" | "stored" | "client_id" | null;
  return_host: string | null;
  /** Where `return_host` came from; absent means unknown. Only a registered web redirect can vouch for an app. */
  return_host_from?: ReturnHostFrom | null;
  /** A shared pathname of registered loopback web callbacks only; not an app identity. */
  loopback_return_path?: string | null;
  returns_to_this_computer: boolean;
  domain_control_verified: boolean;
  sources: AppAccessSource[];
  reads_last_7_days: number;
}

export interface AppAccessGrantRow {
  grant_id: string;
  client_id: string;
  status: string;
  issued_at: string;
  expires_at: string | null;
  grant_json: unknown;
  storage_binding_json: unknown;
  trust_signal_json: unknown;
  metadata_json: unknown;
}

export interface AppAccessEventRow {
  grant_id: string;
  connector_instance_id: string | null;
  last_read_at: string | null;
  revoked_at: string | null;
  reads_last_7_days: string | number;
}

function grantRetention(grant: Record<string, unknown>): AppAccessRetention | null {
  const stated = jsonObject(grant.retention);
  const maxDuration = text(stated.max_duration);
  return maxDuration ? { max_duration: maxDuration, on_expiry: text(stated.on_expiry) } : null;
}

/** Add the limits of more active grants to a source. `hadGrants` tells an unstated limit apart from no grant yet. */
function joinRetention(source: AppAccessSource, hadGrants: boolean, limits: readonly (AppAccessRetention | null)[]): void {
  const known = [...(source.retention_limits ?? (hadGrants ? [null] : [])), ...limits];
  const distinct = [...new Map(known.map((limit) => [JSON.stringify(limit), limit])).values()];
  if (distinct.some((limit) => limit !== null)) source.retention_limits = distinct;
}

/** The approvals of both lists, each once with its earliest moment, oldest first. */
export function joinAppAccessApprovals(...lists: readonly (readonly AppAccessApproval[] | undefined)[]): AppAccessApproval[] {
  const byId = new Map<string, AppAccessApproval>();
  for (const approval of lists.flatMap((list) => list ?? [])) {
    const known = byId.get(approval.id);
    if (!known || Date.parse(approval.issued_at) < Date.parse(known.issued_at)) byId.set(approval.id, approval);
  }
  return [...byId.values()].sort((a, b) => Date.parse(a.issued_at) - Date.parse(b.issued_at) || a.id.localeCompare(b.id));
}

function streamLimit(stream: Record<string, unknown>): AppAccessKindLimit | null {
  const time = jsonObject(stream.time_constraint);
  const since = text(time.since);
  const until = text(time.until);
  const fields = Array.isArray(stream.fields) ? stream.fields.flatMap((field) => text(field) ?? []).sort() : [];
  const records = Array.isArray(stream.resources) ? stream.resources.length : 0;
  const limit = {
    ...(fields.length ? { fields } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(records ? { records } : {}),
  };
  return Object.keys(limit).length ? limit : null;
}

/** What two permissions allow together: every kind of either, and a limit only where neither gives the kind without one. */
export function joinAppAccessKinds(a: AppAccessKinds, b: AppAccessKinds): AppAccessKinds {
  const kinds = [...new Set([...a.kinds, ...b.kinds])].sort();
  const limits: Record<string, AppAccessKindLimit[]> = {};
  for (const kind of kinds) {
    const from = [a, b].filter((side) => side.kinds.includes(kind)).map((side) => side.kind_limits?.[kind]);
    if (from.every((entry) => entry !== undefined)) {
      limits[kind] = [...new Map(from.flat().map((limit) => [JSON.stringify(limit), limit])).values()];
    }
  }
  return Object.keys(limits).length ? { kinds, kind_limits: limits } : { kinds };
}

/** Kinds and their limits are replaced together, so a limit never outlives the permission it came from. */
export function setAppAccessKinds(row: AppAccessKinds, { kinds, kind_limits }: AppAccessKinds): void {
  row.kinds = [...kinds].sort();
  if (kind_limits) row.kind_limits = kind_limits;
  else delete row.kind_limits;
}

/** Attach the grant-scoped timestamps from the shared read projection. */
export function attachGrantLastReads(events: AppAccessEventRow[], reads: {grant_id:string;connector_instance_id:string|null;last_read_at:string}[]): AppAccessEventRow[] {
  const byGrant = new Map(reads.map(row=>[JSON.stringify([row.grant_id,row.connector_instance_id]),row.last_read_at]));
  return events.map(row=>({...row,last_read_at:byGrant.get(JSON.stringify([row.grant_id,row.connector_instance_id])) ?? null}));
}

export interface AppAccessMemberRow {
  created_at?: string;
  grant_id: string;
  package_id: string;
  package_json?: unknown;
}
export interface AppAccessInstanceRow {
  client_id: string;
  handle: string;
  internal_id: string;
}

/**
 * The host an app sends the owner back to: the first redirect address's host
 * and nothing else (no path, query, code or state). It is display text: a custom-scheme or native-app redirect
 * (`myapp://label/...`) also has one, which is the app's own label, not a machine. `returnHostFrom` says which.
 */
export function redirectHost(redirectUris: unknown): string | null {
  const redirect = Array.isArray(redirectUris) ? redirectUris[0] : null;
  if (typeof redirect !== "string") {
    return null;
  }
  try {
    return new URL(redirect).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Where an app's return host came from, which decides whether it is evidence of anything:
 * - `web_redirect`: EVERY redirect the app registered is an http(s) address, and they all name one host, so that host
 *   is the place its sign-in is sent. The order the redirects are stored in changes nothing;
 * - `other_redirect`: redirects are registered but they are not all web addresses on one host: a custom scheme or
 *   native-app form (names no machine), or web addresses at different hosts (the sign-in may go to any of them);
 * - `client_id`: no redirect is on file and the host is only the one written in the client id, an address nobody
 *   observed the sign-in go to (anyone can write any client id).
 * Only `web_redirect` can vouch for an app; the other two are shown and never trusted.
 */
export type ReturnHostFrom = "client_id" | "other_redirect" | "web_redirect";

export function returnHostFrom(redirectUris: unknown, clientIdHost: string | null): ReturnHostFrom | null {
  const redirects = Array.isArray(redirectUris) ? redirectUris : [];
  if (redirects.length === 0) {
    return clientIdHost ? "client_id" : null;
  }
  const hosts = redirects.map((redirect) => {
    const url = typeof redirect === "string" ? URL.parse(redirect) : null;
    return url && (url.protocol === "https:" || url.protocol === "http:") && url.hostname ? url.host.toLowerCase() : null;
  });
  return hosts.every((host) => host !== null && host === hosts[0]) ? "web_redirect" : "other_redirect";
}

/** Discard the entire address except the callback pathname, and do not group ambiguous registrations. */
function loopbackRedirectPath(redirect: unknown): string | null {
  const url = typeof redirect === "string" ? URL.parse(redirect) : null;
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password ||
    !isThisDeviceHost(url.hostname)) {
    return null;
  }
  return url.pathname;
}

/** True only when every registered redirect is an http(s) loopback address: one public or custom-scheme callback makes it false. */
export function allRedirectsLoopback(redirectUris: unknown): boolean {
  return Array.isArray(redirectUris) && redirectUris.length > 0 && redirectUris.every((redirect) => loopbackRedirectPath(redirect) !== null);
}

/** Only name a return host if every possible callback gives the same answer. */
export function knownRedirectHost(redirectUris: unknown): string | null {
  if (allRedirectsLoopback(redirectUris)) return "this computer";
  if (!Array.isArray(redirectUris) || returnHostFrom(redirectUris, null) !== "web_redirect") return null;
  return URL.parse(redirectUris[0])?.host ?? null;
}

export function loopbackReturnPath(redirectUris: unknown): string | null {
  if (!allRedirectsLoopback(redirectUris)) return null;
  const paths = new Set((redirectUris as unknown[]).map(loopbackRedirectPath));
  return paths.size === 1 ? [...paths][0]! : null;
}

export function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return jsonObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const LEADING_WWW = /^www\./;

/** Clients the server re-validated after the fact (scripts/repair/verify-client-domains.ts). One small table, read whole. */
export const CLIENT_DOMAIN_VERIFICATIONS_SQL =
  "SELECT client_id FROM client_domain_verifications WHERE status = 'domain_control_verified'";

/**
 * The one predicate for "the server verified this client's domain", used by Apps and by Activity.
 * It says yes only on positive stored evidence, from either of two places:
 *  - the trust signal the server recorded on a grant when it fetched and validated the client's metadata
 *    document at issuance, naming this exact client (grants issued before d67e6587c2, 2026-09-25, have none);
 *  - a client_domain_verifications row, written when the same validation was re-run for that client later.
 * A client ID that merely looks like an https address, a missing registration row, missing metadata or an
 * unrecognised signal is not evidence.
 */
export function hasDomainControlEvidence(
  clientId: string,
  trustSignalJson: unknown,
  recordedClientIds: ReadonlySet<string> = NO_CLIENTS,
): boolean {
  if (recordedClientIds.has(clientId)) {
    return true;
  }
  const signal = jsonObject(trustSignalJson);
  return signal.status === "domain_control_verified" && signal.subject === clientId;
}
const NO_CLIENTS: ReadonlySet<string> = new Set();

/** The host of a client ID that is a non-root https address, for naming an app that gave no name. Not evidence of anything. */
export function httpsIdentityHost(clientId: string): string | null {
  try {
    const url = new URL(clientId);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && url.pathname !== "/"
      ? url.hostname.toLowerCase()
      : null;
  } catch {
    return null; // not a web-address identity
  }
}

/** Keep provider-native identities opaque unless their binding names a connector. */
export function appAccessConnectorKey(source: {
  kind?: string | null;
  id?: string | null;
  connector_id?: string | null;
} | null | undefined): string | null {
  const id = source?.connector_id ?? (source?.kind === "connector" ? source.id : null);
  return canonicalConnectorKey(id) ?? id ?? null;
}

export function canonicalAppAccessSource(source: AppAccessSourceIdentity): AppAccessSourceIdentity {
  const key = appAccessConnectorKey(source);
  return key
    ? { kind: "connector", id: key, connector_id: key, connection_id: source.connection_id }
    : source;
}

export function connectorDisplayNamesFromManifests(
  manifests: readonly { display_name?: string | null }[]
): Map<string, string> {
  const names = new Map<string, string>();
  for (const manifest of manifests) {
    const key = canonicalConnectorKeyFromManifest(manifest);
    const name = manifest.display_name?.trim();
    if (key && name) {
      names.set(key, name);
    }
  }
  return names;
}

function sameSourceIdentity(a: AppAccessSourceIdentity, b: AppAccessSourceIdentity): boolean {
  return a.kind === b.kind && a.id === b.id && a.connector_id === b.connector_id && a.connection_id === b.connection_id;
}

export function sameAppAccessSource(a: AppAccessSourceIdentity, b: AppAccessSourceIdentity): boolean {
  return sameSourceIdentity(canonicalAppAccessSource(a), canonicalAppAccessSource(b));
}

function later(a: string | null, b: string | null): string | null {
  if (!a) {
    return b;
  }
  return b && Date.parse(b) > Date.parse(a) ? b : a;
}

/** Both stores supply the same persisted facts; event outcome words never enter this projection. */
export function projectAppAccess(
  grants: AppAccessGrantRow[],
  events: AppAccessEventRow[],
  members: AppAccessMemberRow[],
  instances: AppAccessInstanceRow[],
  now: string,
  connections: { connector_id: string; connector_instance_id: string }[] = [],
  recordedClientIds: ReadonlySet<string> = NO_CLIENTS,
): AppAccess[] {
  const apps = new Map<string, AppAccess>();
  const byGrant = new Map<string, AppAccessEventRow[]>();
  for (const event of events) {
    const group = byGrant.get(event.grant_id) ?? [];
    group.push(event);
    byGrant.set(event.grant_id, group);
  }
  const packages = new Map<string, string[]>();
  for (const member of members) {
    packages.set(member.grant_id, [...(packages.get(member.grant_id) ?? []), member.package_id]);
  }
  const handles = new Map(instances.map((row) => [`${row.client_id}\0${row.handle}`, row.internal_id]));
  const storedNames = new Map<string, { name: string; issuedAt: string }>();
  const rememberName = (clientId: string, envelope: unknown, issuedAt: string) => {
    const name = text(jsonObject(jsonObject(jsonObject(envelope).client).client_display).name)?.trim();
    const previous = storedNames.get(clientId);
    if (name && (!previous || Date.parse(issuedAt) > Date.parse(previous.issuedAt) ||
      (Date.parse(issuedAt) === Date.parse(previous.issuedAt) && name.localeCompare(previous.name) < 0))) {
      storedNames.set(clientId, { issuedAt, name });
    }
  };
  const clientsByGrant = new Map(grants.map(row => [row.grant_id, row.client_id]));
  for (const row of grants) {
    rememberName(row.client_id, row.grant_json, row.issued_at);
  }
  for (const member of members) {
    const clientId = clientsByGrant.get(member.grant_id);
    if (clientId && member.created_at) {
      rememberName(clientId, member.package_json, member.created_at);
    }
  }
  for (const row of grants) {
    let app = apps.get(row.client_id);
    if (!app) {
      const metadata = jsonObject(row.metadata_json);
      const registeredName = text(metadata.client_name)?.trim();
      const storedName = storedNames.get(row.client_id)?.name;
      const clientHost = row.metadata_json === null ? httpsIdentityHost(row.client_id) : null;
      const knownHost = knownRedirectHost(metadata.redirect_uris);
      const host = (knownHost === "this computer" ? null : knownHost) ?? redirectHost(metadata.redirect_uris) ?? clientHost;
      let nameSource: AppAccess["client_name_source"] = null;
      if (registeredName) {
        nameSource = "registration";
      } else if (storedName) {
        nameSource = "stored";
      } else if (clientHost) {
        nameSource = "client_id";
      }
      app = {
        client_id: row.client_id,
        client_name: registeredName || storedName || clientHost?.replace(LEADING_WWW, "") || "",
        client_name_source: nameSource,
        return_host: host,
        return_host_from: returnHostFrom(metadata.redirect_uris, clientHost),
        loopback_return_path: loopbackReturnPath(metadata.redirect_uris),
        // Every registered redirect must be loopback, in any order; a registration with no redirects falls back to its host.
        returns_to_this_computer: Array.isArray(metadata.redirect_uris) && metadata.redirect_uris.length > 0
          ? allRedirectsLoopback(metadata.redirect_uris)
          : isThisDeviceHost(host),
        // Set below, from a stored trust signal only: never from the shape of the client ID.
        domain_control_verified: false,
        sources: [],
        reads_last_7_days: 0,
      };
      apps.set(row.client_id, app);
    }
    app.domain_control_verified ||= hasDomainControlEvidence(row.client_id, row.trust_signal_json, recordedClientIds);
    const grantEvents = byGrant.get(row.grant_id) ?? [];
    const revokedAt = grantEvents.reduce<string | null>(
      (value, event) => later(value, event.revoked_at),
      null,
    );
    app.reads_last_7_days += grantEvents.reduce((count, event) => count + Number(event.reads_last_7_days), 0);
    const grant = jsonObject(row.grant_json);
    const binding = jsonObject(row.storage_binding_json);
    const rawSource = jsonObject(grant.source);
    const connectorId = text(binding.connector_id);
    const sourceId = text(rawSource.id) ?? connectorId ?? "";
    const sourceKind = rawSource.kind === "provider_native" ? "provider_native" : "connector";
    const streams = Array.isArray(grant.streams) ? grant.streams.map(jsonObject) : [];
    const sourceKinds = new Map<string | null, AppAccessKinds>();
    for (const stream of streams) {
      const ids =
        Array.isArray(stream.instance_ids) && stream.instance_ids.length ? stream.instance_ids : [null];
      for (const id of ids) {
        const handle = text(id);
        const connection = handle ? (handles.get(`${row.client_id}\0${handle}`) ?? handle) : null;
        const kinds = sourceKinds.get(connection) ?? { kinds: [] };
        const name = text(stream.name);
        const limit = streamLimit(stream);
        sourceKinds.set(connection, name
          ? joinAppAccessKinds(kinds, { kinds: [name], ...(limit ? { kind_limits: { [name]: [limit] } } : {}) })
          : kinds);
      }
    }
    if (!sourceKinds.size) {
      sourceKinds.set(null, { kinds: [] });
    }
    const active =
      row.status === "active" && (!row.expires_at || Date.parse(row.expires_at) > Date.parse(now));
    for (const [connection, kinds] of sourceKinds) {
      const identity: AppAccessSourceIdentity = {
        kind: sourceKind,
        id: sourceId,
        connector_id: connectorId,
        connection_id: connection,
      };
      let source = app.sources.find((entry) => sameSourceIdentity(entry.source, identity));
      if (!source) {
        source = {
          source: identity,
          kinds: [],
          in_force: false,
          first_issued_at: row.issued_at,
          expires_at: null,
          stopped_at: null,
          stopped_reason: null,
          last_read_at: null,
          grant_ids: [],
          active_grant_ids: [],
          package_ids: [],
        };
        app.sources.push(source);
      }
      if (active || !source.in_force) {
        setAppAccessKinds(source, active && !source.in_force ? kinds : joinAppAccessKinds(source, kinds));
      }
      source.grant_ids.push(row.grant_id);
      source.package_ids = [
        ...new Set([...source.package_ids, ...(packages.get(row.grant_id) ?? [])]),
      ].sort();
      if (Date.parse(row.issued_at) < Date.parse(source.first_issued_at)) {
        source.first_issued_at = row.issued_at;
      }
      source.last_read_at = later(
        source.last_read_at,
        grantEvents
          .filter(
            (event) =>
              connection === null ||
              event.connector_instance_id === connection ||
              (event.connector_instance_id === null && sourceKinds.size === 1),
          )
          .reduce<string | null>((value, event) => later(value, event.last_read_at), null),
      );
      if (active) {
        source.expires_at = !source.in_force
          ? row.expires_at
          : source.expires_at === null || row.expires_at === null
            ? null
            : later(source.expires_at, row.expires_at);
        if (grant.access_mode === "single_use" && (!source.in_force || source.short_lived)) source.short_lived = true;
        else delete source.short_lived;
        source.in_force = true;
        joinRetention(source, source.active_grant_ids.length > 0, [grantRetention(grant)]);
        source.active_grant_ids.push(row.grant_id);
        source.active_approvals = joinAppAccessApprovals(source.active_approvals, [
          { id: packages.get(row.grant_id)?.[0] ?? row.grant_id, issued_at: row.issued_at },
        ]);
      } else {
        // A durable revoke before expiry stopped access; otherwise the deadline did.
        const revoked =
          row.status === "revoked" &&
          (!row.expires_at || !revokedAt || Date.parse(revokedAt) < Date.parse(row.expires_at));
        const stopped = revoked ? revokedAt : row.expires_at;
        if (
          !source.stopped_reason ||
          (stopped && (!source.stopped_at || Date.parse(stopped) > Date.parse(source.stopped_at)))
        ) {
          source.stopped_at = stopped;
          source.stopped_reason = revoked ? "removed" : row.expires_at ? "expired" : null;
        }
      }
    }
  }
  for (const app of apps.values()) {
    app.sources = mergeAppAccessSources(app.sources, connections);
    for (const source of app.sources) {
      if (source.in_force) {
        source.stopped_at = null;
        source.stopped_reason = null;
      }
      source.grant_ids.sort();
      source.active_grant_ids.sort();
    }
    app.sources.sort((a, b) => JSON.stringify(a.source).localeCompare(JSON.stringify(b.source)));
  }
  return [...apps.values()].sort((a, b) => a.client_id.localeCompare(b.client_id));
}

/** One persisted connection is one row, regardless of which permission reached it. */
export function mergeAppAccessSources(
  sources: readonly AppAccessSource[],
  connections: readonly { connector_id: string; connector_instance_id: string }[] = [],
): AppAccessSource[] {
  const accounts = new Map<string, Set<string>>();
  for (const row of connections) {
    const key = canonicalConnectorKey(row.connector_id) ?? row.connector_id;
    const ids = accounts.get(key) ?? new Set<string>();
    ids.add(row.connector_instance_id);
    accounts.set(key, ids);
  }
  for (const row of sources) {
    const service = appAccessConnectorKey(row.source);
    if (!service) {
      continue;
    }
    const ids = accounts.get(service) ?? new Set<string>();
    if (row.source.connection_id) ids.add(row.source.connection_id);
    accounts.set(service, ids);
  }
  const merged = new Map<string, AppAccessSource>();
  for (const row of sources) {
    const source = canonicalAppAccessSource(row.source);
    const ids = source.connector_id ? [...(accounts.get(source.connector_id) ?? [])].sort() : [];
    const connection = source.connection_id ?? (ids.length === 1 ? ids[0] ?? null : null);
    const identity = { ...source, connection_id: connection };
    const key = JSON.stringify([identity.kind, identity.id, connection]);
    const previous = merged.get(key);
    if (!previous) {
      merged.set(key, { ...row, source: identity,
        ...(!connection && ids.length > 1 ? { all_accounts: true, connection_ids: ids } : {}),
        kinds: [...row.kinds], grant_ids: [...row.grant_ids], active_grant_ids: [...row.active_grant_ids], package_ids: [...row.package_ids] });
      continue;
    }
    if (row.in_force || !previous.in_force) {
      setAppAccessKinds(previous, row.in_force && !previous.in_force ? row : joinAppAccessKinds(previous, row));
    }
    if (row.active_grant_ids.length) {
      joinRetention(previous, previous.active_grant_ids.length > 0, row.retention_limits ?? [null]);
    }
    previous.grant_ids = [...new Set([...previous.grant_ids, ...row.grant_ids])].sort();
    previous.active_grant_ids = [...new Set([...previous.active_grant_ids, ...row.active_grant_ids])].sort();
    previous.package_ids = [...new Set([...previous.package_ids, ...row.package_ids])].sort();
    if (row.active_approvals) previous.active_approvals = joinAppAccessApprovals(previous.active_approvals, row.active_approvals);
    if (Date.parse(row.first_issued_at) < Date.parse(previous.first_issued_at)) previous.first_issued_at = row.first_issued_at;
    previous.last_read_at = later(previous.last_read_at, row.last_read_at);
    if (row.in_force) {
      if (row.short_lived && (!previous.in_force || previous.short_lived)) previous.short_lived = true;
      else delete previous.short_lived;
      previous.expires_at = !previous.in_force ? row.expires_at : !previous.expires_at || !row.expires_at ? null : later(previous.expires_at,row.expires_at);
      previous.in_force = true;
    }
    if (row.stopped_at && (!previous.stopped_at || Date.parse(row.stopped_at) > Date.parse(previous.stopped_at))) {
      previous.stopped_at = row.stopped_at; previous.stopped_reason = row.stopped_reason;
    }
  }
  return [...merged.values()];
}

/**
 * The grants an owner's removal of these apps covers now: all their access in force, or what they hold through one
 * source. A grant that also reads through another source cannot be ended through one of them.
 */
export function appAccessRemovalTargets(
  apps: readonly AppAccess[],
  clientIds: readonly string[],
  source?: AppAccessSourceIdentity,
): { grantIds: string[] } | { refused: "unknown_app" | "covers_other_sources" } {
  const targets = new Set<string>();
  for (const clientId of new Set(clientIds)) {
    const app = apps.find((entry) => entry.client_id === clientId);
    if (!app) return { refused: "unknown_app" };
    const covered = (entry: AppAccess["sources"][number]) => !source || sameAppAccessSource(entry.source, source);
    for (const entry of app.sources.filter(covered)) {
      for (const id of entry.active_grant_ids) targets.add(id);
    }
    if (app.sources.some((entry) => !covered(entry) && entry.active_grant_ids.some((id) => targets.has(id)))) {
      return { refused: "covers_other_sources" };
    }
  }
  return { grantIds: [...targets] };
}
