// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whose data a storage call may touch.
 *
 * A store that reads or changes a person's data takes a `PersonScope` as a
 * required argument and filters by it. Work that is install-wide on purpose
 * (a maintenance sweep, an admin-only total) takes a `SystemScope` instead,
 * which names its purpose. There is no optional form: a store cannot be
 * called "for nobody in particular" and so return everyone's rows.
 *
 * Only this module makes a scope. Each maker takes a credential that the
 * sign-in middleware has already checked, and resolves the person the same
 * way the request path always has. On an install with one owner every maker
 * returns that owner, so requiring a scope changes no result. A multi-person
 * read authority (one per signed-in person) adds its own maker here.
 *
 * A scope is frozen and recorded in a WeakSet when it is made, so a value
 * built by hand or cast with `as PersonScope` is refused at run time by
 * `requirePersonScope` / `requireStorageScope`. The type brand stops the same
 * mistake at compile time.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { isMintedReadAuthority } from "./read-authority.ts";

declare const madeByPersonScopeModule: unique symbol;

interface PersonScopeFields {
  readonly kind: "person";
  /** The person whose rows the call may read or change (the `owner_subject_id`). */
  readonly personId: string;
  /** Which checked credential the person came from. */
  readonly source: "owner_session" | "bearer" | "owner_token" | "read_authority" | "connection_owner";
}

interface SystemScopeFields {
  readonly kind: "system";
  /** Why the call is install-wide. Shown in errors and reviews. */
  readonly purpose: string;
}

export type PersonScope = PersonScopeFields & {
  readonly [madeByPersonScopeModule]: true;
};
export type SystemScope = SystemScopeFields & {
  readonly [madeByPersonScopeModule]: true;
};
export type StorageScope = PersonScope | SystemScope;

const made = new WeakSet<object>();

function make<T extends PersonScopeFields | SystemScopeFields>(
  fields: T
): T & { readonly [madeByPersonScopeModule]: true } {
  const scope = Object.freeze({ ...fields });
  made.add(scope);
  return scope as unknown as T & { readonly [madeByPersonScopeModule]: true };
}

function personScope(personId: string, source: PersonScopeFields["source"]): PersonScope {
  if (typeof personId !== "string" || personId.trim().length === 0) {
    throw new TypeError("a person scope needs a person: an empty person id has no default owner");
  }
  return make({ kind: "person", personId, source });
}

export function isStorageScope(value: unknown): value is StorageScope {
  return typeof value === "object" && value !== null && made.has(value);
}

/** Refuses anything this module did not make, and system scopes. Stores call it on entry. */
export function requirePersonScope(value: unknown): PersonScope {
  if (!isStorageScope(value)) {
    throw new TypeError("a person scope is required: it is made by server/person-scope.ts from a checked credential");
  }
  if (value.kind !== "person") {
    throw new TypeError(`a person scope is required, not an install-wide scope (${value.purpose})`);
  }
  return value;
}

/** Refuses anything this module did not make, and person scopes. Install-wide stores call it on entry. */
export function requireSystemScope(value: unknown): SystemScope {
  if (!isStorageScope(value)) {
    throw new TypeError("an install-wide scope is required: it is made by server/person-scope.ts");
  }
  if (value.kind !== "system") {
    throw new TypeError("an install-wide scope is required, not one person's scope");
  }
  return value;
}

export function requireStorageScope(value: unknown): StorageScope {
  if (!isStorageScope(value)) {
    throw new TypeError("a storage scope is required: it is made by server/person-scope.ts");
  }
  return value;
}

// --- Makers. Each mirrors the resolution its request path already used. ---

/**
 * The owner signed in with a session cookie. The person is the session's
 * subject, else the owner the caller explicitly configured. A session with
 * no subject and no configured owner is refused: it never acts as the
 * install's default owner.
 */
export function personScopeFromOwnerSession(
  req: { readonly ownerSession?: unknown },
  configuredOwnerSubjectId: string | null | undefined
): PersonScope {
  const sessionSubject = (req.ownerSession as { sub?: string } | null | undefined)?.sub;
  const subjectId =
    typeof sessionSubject === "string" && sessionSubject.trim().length > 0
      ? sessionSubject
      : configuredOwnerSubjectId;
  if (typeof subjectId !== "string" || subjectId.trim().length === 0) {
    throw Object.assign(new Error("Invalid or expired token"), { code: "authentication_error" });
  }
  return personScope(subjectId, "owner_session");
}

function requireTokenSubjectId(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw Object.assign(new Error("Invalid or expired token"), { code: "authentication_error" });
  }
  return value;
}

/** A checked bearer token names a person through its grant or its own subject. */
export function personScopeFromBearer(
  tokenInfo: { readonly grant?: unknown; readonly subject_id?: string | null } | null | undefined
): PersonScope {
  const grant = tokenInfo?.grant as { subject?: { id?: unknown } | null } | null | undefined;
  const grantSubject =
    typeof grant?.subject?.id === "string" && grant.subject.id.trim().length > 0 ? grant.subject.id : undefined;
  return personScope(requireTokenSubjectId(grantSubject || tokenInfo?.subject_id), "bearer");
}

/** A checked owner token must carry its own subject. */
export function personScopeFromOwnerToken(req: {
  readonly tokenInfo?: { readonly subject_id?: string | null } | null;
}): PersonScope {
  return personScope(requireTokenSubjectId(req.tokenInfo?.subject_id), "owner_token");
}

/**
 * A person the read authority resolved from a checked credential (a session,
 * an app approval, a person token). An install with several people uses this
 * maker: it never falls back to a default owner. A server-pages authority has
 * no data owner and is refused.
 */
export function personScopeFromReadAuthority(authority: unknown): PersonScope {
  if (!isMintedReadAuthority(authority)) {
    throw new TypeError("a read authority made by resolveReadAuthority is required");
  }
  if (authority.access !== "own_data") {
    throw new TypeError("a server-pages authority has no data owner, so it cannot make a person scope");
  }
  return personScope(authority.dataOwner, "read_authority");
}

/**
 * The signed-in person of a route that runs behind the read authority middleware, as a scope.
 * Like `ownDataOwner` in read-authority.ts it throws, rather than choosing someone, on a request
 * the middleware did not mark or on a server page.
 */
export function ownPersonScope(req: { readonly readAuthority?: unknown }): PersonScope {
  if (!isMintedReadAuthority(req.readAuthority) || req.readAuthority.access !== "own_data") {
    throw new Error("read authority missing: route is not behind readAuthorityMiddleware");
  }
  return personScope(req.readAuthority.dataOwner, "read_authority");
}

/**
 * A subject the request path already resolved from a checked credential
 * (session cookie, token, or the sole person of an install with sign-in off),
 * for routes that do not run the read-authority middleware. The caller must
 * have refused a request with no such subject; this maker takes none by default.
 */
export function personScopeFromCheckedSubject(
  subjectId: string,
  source: PersonScopeFields["source"]
): PersonScope {
  if (typeof subjectId !== "string" || subjectId.length === 0) {
    throw new TypeError("a checked subject is required: this maker has no default owner");
  }
  return personScope(subjectId, source);
}

// --- Work the server starts on its own. ---

const handlingRequest = new AsyncLocalStorage<true>();

/**
 * Runs `next` as the handling of one network request. The transport calls it
 * from its first request hook, so every later hook, handler and promise the
 * request starts runs inside it. Inside, `personScopeForConnectionOwner`
 * refuses to run: a request acts for the person who sent it.
 */
export function runAsRequest<T>(next: () => T): T {
  return handlingRequest.run(true, next);
}

/**
 * Starts work that a request queues but that the server then does on its own
 * (a repair after a connection is created). The work no longer counts as the
 * request. Every call is listed by the person-scope ratchet and reviewed.
 */
export function detachFromRequest<T>(work: () => T): T {
  return handlingRequest.exit(work);
}

/**
 * The owner of a connection, for work the server starts on its own behalf: a
 * scheduled sync, a queued repair, a sweep that acts on one connection at a
 * time. The caller found the connection while doing install-wide work, so it
 * must hold the `SystemScope` it read the connection under, and it passes the
 * owner that the connection's own row names (`connector_instances.owner_subject_id`).
 * Request paths never use this: they take the person from the request, and
 * a call made while a request is being handled throws (see `runAsRequest`).
 */
export function personScopeForConnectionOwner(system: SystemScope, ownerSubjectId: string): PersonScope {
  if (!isStorageScope(system) || system.kind !== "system") {
    throw new TypeError("a connection owner's scope is made only during install-wide work");
  }
  if (handlingRequest.getStore()) {
    throw new TypeError("a request cannot act as a connection's owner: take the person from the request");
  }
  if (typeof ownerSubjectId !== "string" || ownerSubjectId.length === 0) {
    throw new TypeError("a connection owner is required: this maker has no default owner");
  }
  return personScope(ownerSubjectId, "connection_owner");
}

/**
 * Install-wide work. Every call site is listed in the person-scope ratchet
 * (test/person-scope-ratchet.test.ts), so a new one is reviewed.
 */
export function systemScope(purpose: string): SystemScope {
  if (purpose.trim().length === 0) {
    throw new TypeError("an install-wide scope must name its purpose");
  }
  return make({ kind: "system", purpose });
}

// --- SQL filters for tables that reach a person through connector_instance_id. ---

function personConnectionSql(column: string, person: string): string {
  // The rule names the column twice. A SQLite caller may pass a positional `?` as the column (a single-row write
  // for a bound connection id); a `?` cannot be read twice, so it is read once into a one-row table first.
  if (column.includes("?")) {
    return `EXISTS (SELECT 1 FROM (SELECT ${column} AS id) AS target WHERE ${personConnectionSql("target.id", person)})`;
  }
  const owned = `${column} IN (SELECT own.connector_instance_id FROM connector_instances AS own WHERE own.owner_subject_id = ${person})`;
  const heldBySomeone = "SELECT held.connector_instance_id FROM connector_instances AS held WHERE held.owner_subject_id IS NOT NULL";
  return `(${owned} OR ((SELECT COUNT(*) FROM people) < 2 AND ${column} NOT IN (${heldBySomeone})))`;
}

/**
 * The rows of a table keyed by `connector_instance_id` that a person may see.
 *
 * On a server that has had people (two or more `people` rows; a removed or
 * purged person keeps theirs, so the fact never goes back): the rows of the
 * connections the person owns, and nothing else. A row whose connection id
 * has no `connector_instances` row, or whose connection has no owner or an
 * owner id that names no person, belongs to no one and is returned to no
 * one, the administrator included. `records` and the tables beside it have
 * no foreign key to `connector_instances`, so such rows can exist (a data
 * source removed before the server had people).
 *
 * On a server that has only ever had one person, everything that is not held
 * by another owner id is that person's, as before: their own connections, the
 * ones with no owner, and rows with no connection row. Hiding those would take
 * away what the only person here saw the day before; the before-invite check
 * gives them an owner before anyone else can join (server/people-upgrade.ts).
 *
 * Every subquery is uncorrelated: both databases evaluate each once per
 * statement (SQLite as a temporary index, PostgreSQL as a hashed subplan).
 */
export function sqlitePersonConnectionFilter(
  scope: PersonScope,
  column = "connector_instance_id"
): { readonly sql: string; readonly binds: readonly [string] } {
  const { personId } = requirePersonScope(scope);
  return {
    binds: [personId],
    sql: personConnectionSql(column, "?"),
  };
}

/** The PostgreSQL form of `sqlitePersonConnectionFilter`; `parameterIndex` is the `$n` that holds the person id. */
export function postgresPersonConnectionFilter(
  scope: PersonScope,
  parameterIndex: number,
  column = "connector_instance_id"
): { readonly sql: string; readonly param: string } {
  const { personId } = requirePersonScope(scope);
  return {
    param: personId,
    sql: personConnectionSql(column, `$${parameterIndex}`),
  };
}
