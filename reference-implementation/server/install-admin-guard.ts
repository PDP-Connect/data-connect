// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The guard in front of every install-level cookie route (connector install, remote access, recovery
 * kit): the caller's own cookie session plus its CSRF pair, then the read-authority check on who the
 * session belongs to. The server and the remote-access test fixtures build it here, so a test cannot
 * pass against an order of checks the server does not use.
 *
 * The CSRF pair is checked first. A request with no session therefore gets 403 `csrf_required`, not
 * 401, exactly as for every other install route.
 */
import {
	READS_THROUGH_READ_AUTHORITY,
	type ReadAuthority,
	type ReadAuthorityRequest,
	installAdminRefusalMessage,
	openInstanceSession,
	readAuthorityMiddleware,
} from "./read-authority.ts";
import { localRequestsOnlyRefusal, type createOwnerAuthPlaceholder } from "./owner-auth.ts";
import { createPeopleStore } from "./stores/people-store.ts";

type OwnerAuth = ReturnType<typeof createOwnerAuthPlaceholder>;

interface GuardRequest {
	body?: unknown;
	headers?: Record<string, string | string[] | undefined>;
}

export interface InstallAdminGuardDeps<Res> {
	/** Read on every request: the owner auth may be attached after the guard is built. */
	readonly ownerAuth: () => OwnerAuth | null | undefined;
	/** Writes the server's error body for a refusal. */
	readonly refuse: (res: Res, status: number, code: string, message: string) => void;
	/** Writes the server's error body for an error thrown while checking. */
	readonly fail: (res: Res, error: Error) => void;
	/**
	 * Whether the request comes from the device the server runs on. With owner sign-in off the install's
	 * only person is the caller, so only such a request may act as them.
	 */
	readonly isFromThisDevice: (req: GuardRequest) => boolean;
}

export type InstallGuardPurpose = "person_data" | "server_page";

export function createInstallAdminGuard<Res>(deps: InstallAdminGuardDeps<Res>) {
	return (purpose: InstallGuardPurpose) =>
		Object.assign(
			(req: GuardRequest, res: Res, next: () => void) => {
				const auth = deps.ownerAuth();
				if (!auth) {
					deps.refuse(res, 401, "no_credential", installAdminRefusalMessage("no_credential", ""));
					return;
				}
				if (!auth.enabled && !deps.isFromThisDevice(req)) {
					const refusal = localRequestsOnlyRefusal(req);
					deps.refuse(res, 403, refusal.code, refusal.message);
					return;
				}
				const check = readAuthorityMiddleware<ReadAuthorityRequest & { readAuthority?: ReadAuthority }, Res>(
					{
						people: createPeopleStore(),
						// With owner sign-in off nobody has a session; the install's only active person is the
						// caller, exactly as for reads (`openInstanceSession`). Two or more people refuse.
						readSession: (request) =>
							auth.enabled
								? auth.readOwnerSession(request as unknown as Parameters<typeof auth.readOwnerSession>[0])
								: openInstanceSession(createPeopleStore(), deps.isFromThisDevice(request as GuardRequest), () => undefined),
					},
					{
						purpose,
						refuse: (response, refusal) =>
							deps.refuse(response, refusal.status, refusal.code, installAdminRefusalMessage(refusal.code, refusal.message)),
					},
				);
				const originalBody = req.body;
				// The console forwards the token in a header for its internal requests.
				if (req.headers?.["x-pdpp-csrf"]) {
					req.body = { ...(req.body && typeof req.body === "object" ? req.body : {}), _csrf: req.headers["x-pdpp-csrf"] };
				}
				auth.requireCookieMutationCsrf(
					req as unknown as Parameters<typeof auth.requireCookieMutationCsrf>[0],
					res as unknown as Parameters<typeof auth.requireCookieMutationCsrf>[1],
					() => {
						req.body = originalBody;
						void Promise.resolve(check(req as unknown as ReadAuthorityRequest, res, next)).catch((err) =>
							deps.fail(res, err as Error),
						);
					},
				);
			},
			{ [READS_THROUGH_READ_AUTHORITY]: true as const },
		);
}
