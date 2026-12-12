// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one place that answers, for a read: who is reading, and whose data is it.
 *
 * Several people share one install and each sees only their own data. Every
 * read of a person's data (a `/_ref` read, a resource-server read, a console
 * read, which reaches the server over HTTP and so arrives here too) takes its
 * answer from `resolveReadAuthority`. No other code decides whose data a request
 * may read. The answer is small and typed:
 *
 *   own_data          the reader is a person, or acts for one, and `dataOwner`
 *                     is that same person. Today a reader reads only their own
 *                     data. Background work reads its connection owner's.
 *   server_pages_only an admin's session, asked for a server page. It carries
 *                     no data owner, so it cannot be used to read anyone's data.
 *   refusal           no person stands behind the request, or that person is
 *                     unknown or removed. A refusal never falls back to the
 *                     install's only person, the configured owner or a cache.
 *
 * Who is reading comes from exactly one kind of credential (DESIGN section 8):
 * a session cookie (`person_session`), an approval a person gave an app
 * (`app_approval`), a token a person made (`person_token`), a collector a person
 * enrolled (`collector`), or, with no request at all, the owner of the
 * connection a background job works on (`background_job`). A request that
 * carries two credentials of different people is refused.
 *
 * The authority answers whose data a read is about, not which part of it. An
 * app approval's stream and field limits stay enforced where they are today;
 * `own_data` never means "all of it".
 *
 * `ReadAuthority` can only be produced here, so a storage read that takes one as an
 * argument cannot be called without going through this function.
 */

import { isLiveAdmin, type PeopleStore } from "./stores/people-store.ts";

export type ReaderKind =
	| "person_session"
	| "app_approval"
	| "person_token"
	| "collector"
	| "background_job";

export interface Reader {
	readonly kind: ReaderKind;
	/** The person the reader acts for. */
	readonly subjectId: string;
}

export interface AdminReader {
	/** `admin_owner_bearer`: the admin's own owner bearer, for a server page the console reads over the resource server. */
	readonly kind: "admin_session" | "admin_owner_bearer";
	readonly subjectId: string;
}

declare const producedByResolveReadAuthority: unique symbol;

/** A read of the person's own data. `dataOwner` is the person whose rows may be read. */
export interface OwnDataAuthority {
	readonly access: "own_data";
	readonly dataOwner: string;
	readonly reader: Reader;
}

/** An admin on a server page. There is no data owner: no person's data is in scope. */
export interface ServerPagesAuthority {
	readonly access: "server_pages_only";
	readonly dataOwner: null;
	readonly reader: AdminReader;
}

/**
 * The brand makes an answer unforgeable in type terms: only this module can
 * construct one, so a function that takes a `ReadAuthority` was reached through
 * `resolveReadAuthority`.
 */
export type ReadAuthority = (OwnDataAuthority | ServerPagesAuthority) & {
	readonly [producedByResolveReadAuthority]: true;
};

/**
 * Every authority this module made. The type brand stops a careless caller at
 * compile time; this set stops `as ReadAuthority` at run time.
 */
const minted = new WeakSet<object>();

/**
 * Makes the authority from a frozen copy of the parts, so nothing the caller
 * still holds (the input object or its reader) can change what the minted
 * authority says after it was recorded as genuine.
 */
function mint(value: OwnDataAuthority | ServerPagesAuthority): ReadAuthority {
	const authority = Object.freeze({
		...value,
		reader: Object.freeze({ ...value.reader }),
	});
	minted.add(authority);
	return authority as ReadAuthority;
}

export function isMintedReadAuthority(value: unknown): value is ReadAuthority {
	return typeof value === "object" && value !== null && minted.has(value);
}

function assertMinted(value: unknown): asserts value is ReadAuthority {
	if (!isMintedReadAuthority(value))
		throw new Error("not a read authority made by resolveReadAuthority");
}

export type ReadRefusalCode =
	| "no_credential"
	| "unknown_person"
	| "person_removed"
	| "conflicting_credentials"
	| "unsupported_credential"
	| "server_pages_need_session"
	| "not_admin";

/** Words for a refused install-wide change: no sign-in is told to sign in; only a signed-in non-admin is told it needs an admin. */
export function installAdminRefusalMessage(code: ReadRefusalCode, message: string): string {
	if (code === "no_credential") return "Sign in to change this.";
	if (code === "not_admin") return "Only an admin can change this.";
	return message;
}

export interface ReadRefusal {
	readonly code: ReadRefusalCode;
	readonly message: string;
	readonly status: 401 | 403;
}

export type ReadAuthorityAnswer =
	| { readonly ok: true; readonly authority: ReadAuthority }
	| { readonly ok: false; readonly refusal: ReadRefusal };

/**
 * What a read is for. A server page needs an admin; a person's data needs only the person.
 * `server_page` takes the admin's own session. `server_page_by_bearer` is the same page read
 * with the admin's owner bearer, for the resource-server routes the console reads that way.
 */
export type ReadPurpose = "person_data" | "server_page" | "server_page_by_bearer";

/** The parts of a request this function reads. Set by the auth middleware that ran before it. */
export interface ReadAuthorityRequest {
	readonly deviceExporter?: { readonly ownerSubjectId?: string | null } | null;
	readonly headers: Record<string, string | string[] | undefined>;
	readonly tokenInfo?: {
		readonly client_id?: string | null;
		readonly grant?: unknown;
		readonly grant_id?: string | null;
		readonly pdpp_token_kind?: string;
		readonly subject_id?: string | null;
	} | null;
}

export type ReadAuthorityInput =
	| {
			readonly source: "request";
			readonly purpose: ReadPurpose;
			readonly req: ReadAuthorityRequest;
	  }
	| {
			readonly source: "background";
			/** The owner of the connection the job works on. */
			readonly connectionOwnerSubjectId: string | null | undefined;
	  };

export interface ReadAuthorityDeps {
	readonly people: Pick<PeopleStore, "findBySubject">;
	/** For open server pages, recheck the sole live administrator for this request at the authority boundary. */
	readonly recheckOpenAdministrator?: (req: ReadAuthorityRequest) => Promise<{ readonly sub: string } | null>;
	/** The soft session reader: the live session of the request's cookie, or null. */
	readonly readSession: (
		req: ReadAuthorityRequest,
	) => Promise<{ readonly sub: string } | null>;
}

function refuse(
	code: ReadRefusalCode,
	status: 401 | 403,
	message: string,
): ReadAuthorityAnswer {
	return { ok: false, refusal: { code, message, status } };
}

function nonEmpty(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function grantSubject(grant: unknown): string | null {
	if (grant === null || typeof grant !== "object") return null;
	const subject = (grant as { subject?: unknown }).subject;
	if (subject === null || typeof subject !== "object") return null;
	return nonEmpty((subject as { id?: unknown }).id);
}

/** The credentials a request carries, each already validated by the auth middleware or session store. */
async function readersOf(
	req: ReadAuthorityRequest,
	deps: ReadAuthorityDeps,
): Promise<{ readers: Reader[]; unsupported: boolean }> {
	const readers: Reader[] = [];
	let unsupported = false;
	const session = await deps.readSession(req);
	const sessionSubject = nonEmpty(session?.sub);
	if (sessionSubject)
		readers.push({ kind: "person_session", subjectId: sessionSubject });
	const token = req.tokenInfo;
	if (token) {
		const kind = token.pdpp_token_kind;
		// `run_blob_upload` is not accepted: no read route takes it today, so it
		// reads as unsupported until the lane that needs it adds it with its route.
		if (kind === "owner") {
			const subject = nonEmpty(token.subject_id);
			if (subject) readers.push({ kind: "person_token", subjectId: subject });
			else unsupported = true;
		} else if (kind === "client" || kind === "mcp_package") {
			const fromGrant = grantSubject(token.grant);
			const fromToken = nonEmpty(token.subject_id);
			if (fromGrant && fromToken && fromGrant !== fromToken) unsupported = true;
			else {
				const subject = fromGrant ?? fromToken;
				if (subject) readers.push({ kind: "app_approval", subjectId: subject });
				else unsupported = true;
			}
		} else unsupported = true;
	}
	const collectorSubject = nonEmpty(req.deviceExporter?.ownerSubjectId);
	if (collectorSubject)
		readers.push({ kind: "collector", subjectId: collectorSubject });
	return { readers, unsupported };
}

/** The person must exist and not be removed. Returns the refusal, or the person's admin flag. */
async function activePerson(
	subjectId: string,
	deps: ReadAuthorityDeps,
	openAdministrator?: {
		readonly recheck: NonNullable<ReadAuthorityDeps["recheckOpenAdministrator"]>;
		readonly req: ReadAuthorityRequest;
	},
): Promise<{ isAdmin: boolean } | ReadAuthorityAnswer> {
	if (openAdministrator) {
		const administrator = await openAdministrator.recheck(openAdministrator.req);
		return administrator?.sub === subjectId
			? { isAdmin: true }
			: refuse("no_credential", 401, "Sign in to read this.");
	}
	const person = await deps.people.findBySubject(subjectId);
	if (!person)
		return refuse(
			"unknown_person",
			401,
			"No person stands behind this request.",
		);
	if (person.removedAt !== null || person.pausedAt != null)
		return refuse("person_removed", 401, "This person was removed.");
	return { isAdmin: person.isAdmin };
}

function isRefusal(
	value: { isAdmin: boolean } | ReadAuthorityAnswer,
): value is ReadAuthorityAnswer {
	return "ok" in value;
}

export async function resolveReadAuthority(
	deps: ReadAuthorityDeps,
	input: ReadAuthorityInput,
): Promise<ReadAuthorityAnswer> {
	if (input.source === "background") {
		const owner = nonEmpty(input.connectionOwnerSubjectId);
		if (!owner)
			return refuse("no_credential", 401, "This job has no connection owner.");
		const person = await activePerson(owner, deps);
		if (isRefusal(person)) return person;
		return {
			ok: true,
			authority: mint({
				access: "own_data",
				dataOwner: owner,
				reader: { kind: "background_job", subjectId: owner },
			}),
		};
	}

	const { readers, unsupported } = await readersOf(input.req, deps);
	if (unsupported && readers.length === 0)
		return refuse(
			"unsupported_credential",
			403,
			"This credential does not name a person.",
		);
	if (unsupported)
		return refuse(
			"conflicting_credentials",
			401,
			"The credentials on this request do not name one person.",
		);
	const first = readers[0];
	if (!first) return refuse("no_credential", 401, "Sign in to read this.");
	if (readers.some((reader) => reader.subjectId !== first.subjectId))
		return refuse(
			"conflicting_credentials",
			401,
			"The credentials on this request name different people.",
		);
	const person = await activePerson(
		first.subjectId,
		deps,
		input.purpose === "server_page" && deps.recheckOpenAdministrator
			? { recheck: deps.recheckOpenAdministrator, req: input.req }
			: undefined,
	);
	if (isRefusal(person)) return person;

	if (input.purpose === "person_data")
		return {
			ok: true,
			authority: mint({
				access: "own_data",
				dataOwner: first.subjectId,
				reader: first,
			}),
		};

	// A server page: only an admin's own credential, and it carries no data owner. That credential is the
	// session, or for `server_page_by_bearer` the owner bearer. No app token or collector opens a server page.
	const byBearer = input.purpose === "server_page_by_bearer";
	const credential = readers.find(
		(reader) => reader.kind === (byBearer ? "person_token" : "person_session"),
	);
	if (!credential || readers.length !== 1)
		return refuse(
			"server_pages_need_session",
			403,
			byBearer ? "Server pages need an admin's own owner bearer." : "Server pages need an admin's own sign-in.",
		);
	if (!person.isAdmin)
		return refuse("not_admin", 403, "Only an admin can open server pages.");
	return {
		ok: true,
		authority: mint({
			access: "server_pages_only",
			dataOwner: null,
			reader: { kind: byBearer ? "admin_owner_bearer" : "admin_session", subjectId: credential.subjectId },
		}),
	};
}

/**
 * The session of an install that runs with owner auth off. Nobody signs in
 * there, so the person is the install's only active one, and only for a
 * request from the device the server runs on (`fromThisDevice`, the server's
 * `isProvenLocalRequest` verdict). A request from anywhere else is nobody.
 * With no active person, or with two or more, nobody can be chosen and the
 * answer is null, so the read is refused; `onAmbiguous` lets the caller log
 * that. This is not part of `resolveReadAuthority`: the caller wires it as the
 * session reader, and it is the only place a person is chosen without a
 * credential.
 */
export async function openInstanceSession(
	people: Pick<PeopleStore, "list">,
	fromThisDevice: boolean,
	onAmbiguous: (activePeople: number) => void,
): Promise<{ readonly sub: string } | null> {
	const person = await openInstancePerson(people, fromThisDevice, onAmbiguous);
	return person ? { sub: person.subjectId } : null;
}

/**
 * With owner auth off: the install's only active person, and whether they are
 * an administrator. Every open-server role answer (the account view, the
 * People reads, server pages) is composed here, so they cannot disagree.
 * Nobody unless the request comes from this device (openInstancePerson).
 */
export async function readOpenPersonRole(
	people: Pick<PeopleStore, "list">,
	fromThisDevice: boolean,
	onAmbiguous: (activePeople: number) => void = () => {},
) {
	const person = await openInstancePerson(people, fromThisDevice, onAmbiguous);
	return { person, isAdmin: isLiveAdmin(person) };
}

/** The person `openInstanceSession` chooses, as the full record. */
export async function openInstancePerson(
	people: Pick<PeopleStore, "list">,
	fromThisDevice: boolean,
	onAmbiguous: (activePeople: number) => void = () => {},
) {
	if (!fromThisDevice) return null;
	const active = (await people.list()).filter(
		(person) => person.removedAt === null && person.pausedAt == null,
	);
	if (active.length === 1) return active[0] ?? null;
	onAmbiguous(active.length);
	return null;
}

/**
 * The key a read cache must use. It names the reader and the data owner, so an
 * entry made for one reader is never found by another, and a future kind of
 * reader (a share) that reads the same owner's data does not share an entry
 * with the owner.
 */
export function readAuthorityCacheKey(authority: ReadAuthority): string {
	assertMinted(authority);
	return `reader:${authority.reader.kind}:${authority.reader.subjectId}:owner:${authority.dataOwner ?? "none"}`;
}

/**
 * Marker for a route middleware built by `readAuthorityMiddleware`. The route table
 * reads it, so the inventory can tell which routes resolve their authority here.
 */
export const READS_THROUGH_READ_AUTHORITY = Symbol.for(
	"pdpp.readsThroughReadAuthority",
);

export type ReadAuthorityHandler<Req, Res> = ((
	req: Req,
	res: Res,
	next: () => void,
) => Promise<void>) & { readonly [READS_THROUGH_READ_AUTHORITY]: true };

/**
 * A route middleware: resolves the authority, hangs it on the request as
 * `req.readAuthority`, or answers with the typed refusal. Put it after the route's
 * own auth middleware (`requireToken`, `requireOwnerSession`, the collector
 * credential check), which is what makes `tokenInfo` and `deviceExporter` known.
 */
export function readAuthorityMiddleware<
	Req extends ReadAuthorityRequest & { readAuthority?: ReadAuthority },
	Res,
>(
	deps: ReadAuthorityDeps,
	options: {
		readonly purpose: ReadPurpose;
		readonly refuse: (res: Res, refusal: ReadRefusal) => void;
	},
): ReadAuthorityHandler<Req, Res> {
	const handler = async (req: Req, res: Res, next: () => void) => {
		const answer = await resolveReadAuthority(deps, {
			purpose: options.purpose,
			req,
			source: "request",
		});
		if (!answer.ok) {
			options.refuse(res, answer.refusal);
			return;
		}
		req.readAuthority = answer.authority;
		next();
	};
	return Object.assign(handler, {
		[READS_THROUGH_READ_AUTHORITY]: true as const,
	});
}

/**
 * The person whose data a handler may read, taken from the authority the
 * middleware attached. A handler that reaches here without the middleware, or
 * on a server page, throws instead of choosing someone.
 */
export function ownDataOwner(req: {
	readonly readAuthority?: ReadAuthority;
}): string {
	const authority = req.readAuthority;
	if (authority !== undefined) assertMinted(authority);
	if (authority?.access !== "own_data")
		throw new Error(
			"read authority missing: route is not behind readAuthorityMiddleware",
		);
	return authority.dataOwner;
}
