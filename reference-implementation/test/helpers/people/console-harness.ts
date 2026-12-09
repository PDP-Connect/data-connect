// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs console server modules outside Next.js, as one browser request at a time.
 *
 * Only the framework boundary is replaced: `next/headers` reads the cookie of
 * the request being simulated, `next/navigation`'s `redirect` throws, and
 * `server-only` and React's `cache` are inert. The console code, its module
 * state and its `fetch` calls to the running server are the real ones. No
 * `mock.module`.
 *
 * `cache()` is a pass-through here. Real Next scopes it to one request, so
 * the harness never lets a result leak across requests. Using one request per
 * call is what Next does.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

import type { PeopleWorld, PersonId } from "./world.ts";

interface RequestScope {
	readonly cookie: string;
	/** The address the browser asked for; localhost unless a test says otherwise. */
	readonly host?: string;
}

const scope = new AsyncLocalStorage<RequestScope>();
const SHIM_SOURCES: Record<string, string> = {
	"next/headers": `
    const store = globalThis.__peopleConsoleScope;
    export async function cookies() {
      const cookie = store.getStore()?.cookie ?? "";
      return { get(name) {
        for (const part of cookie.split(";")) {
          const [k, ...v] = part.trim().split("=");
          if (k === name) return { name, value: v.join("=") };
        }
        return undefined;
      } };
    }
    export async function headers() { return new Headers({ host: store.getStore()?.host ?? "localhost" }); }
  `,
	"next/navigation": `
    export function redirect(to) { const e = new Error("NEXT_REDIRECT:" + to); e.digest = "NEXT_REDIRECT"; throw e; }
    export function unstable_rethrow(error) { if (error?.digest === "NEXT_REDIRECT") throw error; }
  `,
	"next/cache": `export function revalidatePath() {} export function revalidateTag() {}`,
	react: `export function cache(fn) { return fn; }`,
	"server-only": "",
};

let installed = false;

function installShims(): void {
	if (installed) return;
	installed = true;
	(globalThis as Record<string, unknown>).__peopleConsoleScope = scope;
	registerHooks({
		load(url, context, nextLoad) {
			if (url.startsWith("people-shim:")) {
				const name = url.slice("people-shim:".length);
				return {
					format: "module",
					shortCircuit: true,
					source: SHIM_SOURCES[name] ?? "",
				};
			}
			return nextLoad(url, context);
		},
		resolve(specifier, context, nextResolve) {
			if (specifier in SHIM_SOURCES) {
				return { shortCircuit: true, url: `people-shim:${specifier}` };
			}
			return nextResolve(specifier, context);
		},
	});
}

const CONSOLE_LIB = new URL(
	"../../../../apps/console/src/app/(console)/lib/",
	import.meta.url,
);

/** The before-invite actions the page calls (people-actions.ts), as the console runs them against the real server. */
export interface PeopleActionsModule {
	checkFirstInvite(signInName: string, displayName: string): Promise<Record<string, unknown>>;
	claimUnassigned(checked: { displayName: string; signInName: string }): Promise<Record<string, unknown>>;
	createInvite(name: string, idempotencyKey: string): Promise<Record<string, unknown>>;
}

export interface ConsoleHarness {
	/** The console's People actions, loaded on first use so a test that does not call them never loads them. */
	peopleActions(): Promise<PeopleActionsModule>;
	/** Run `fn` as one browser request that carries `person`'s session cookie. */
	asRequest<T>(person: PersonId, fn: () => Promise<T>): Promise<T>;
	/** Run `fn` as one browser request that carries this session cookie (`name=value`), for a session the test signed in itself. */
	asSession<T>(cookie: string, fn: () => Promise<T>): Promise<T>;
	/** As `asSession`, for a browser that reached the console at `host` (for example an address another person can open). */
	asSessionAt<T>(cookie: string, host: string, fn: () => Promise<T>): Promise<T>;
	/** Run `fn` as one browser request that carries this session cookie (a person the world did not seed). */
	asCookie<T>(sessionCookie: string, fn: () => Promise<T>): Promise<T>;
	/** The reads Home makes, called as the console calls them. */
	refClient: HomeReadsModule;
	bootstrap: OperatorBootstrapModule;
	ownerToken: OwnerTokenModule;
	exportRecoveryKitAction: (password: string) => Promise<{ ok: boolean; code?: string; message?: string }>;
}

/**
 * The parts of the console modules these tests call, written out by hand.
 * The modules are loaded by a computed path, and typed here, so this
 * package's `tsc` never follows them into `apps/console` (which has its own
 * compiler settings and typecheck). `connector-readiness.test.ts` does the
 * same.
 */
export interface BootstrapFlow {
	flowId: string;
	token?: string | null;
}

export interface OperatorBootstrapModule {
	DASHBOARD_BOOTSTRAP_CLIENT_ID: string;
	approveOwnerBootstrapFlow(
		flowId: string,
		subjectId: string,
	): Promise<BootstrapFlow>;
	exchangeOwnerBootstrapToken(flowId: string): Promise<BootstrapFlow>;
	getOwnerBootstrapFlow(flowId: string): Promise<BootstrapFlow | null>;
	startOwnerBootstrapFlow(
		clientId: string,
		name: string,
	): Promise<BootstrapFlow>;
}

export interface HomeReadsModule {
	listAppAccess(): Promise<{ data: unknown[] }>;
	listConnectorSummaries(options?: { limit?: number }): Promise<{ data: unknown[] }>;
}

export interface OwnerTokenModule {
	getOwnerToken(force?: boolean): Promise<string>;
}

export async function startConsoleHarness(
	world: Pick<PeopleWorld, "asUrl" | "rsUrl"> & { people?: Partial<PeopleWorld["people"]> },
): Promise<ConsoleHarness> {
	process.env.PDPP_AS_URL = world.asUrl;
	process.env.PDPP_RS_URL = world.rsUrl;
	installShims();
	const ownerToken: OwnerTokenModule = await import(
		pathToFileURL(new URL("owner-token.ts", CONSOLE_LIB).pathname).href
	);
	const bootstrap: OperatorBootstrapModule = await import(
		pathToFileURL(new URL("operator-bootstrap.ts", CONSOLE_LIB).pathname).href
	);
	const refClient: HomeReadsModule = await import(
		pathToFileURL(new URL("ref-client.ts", CONSOLE_LIB).pathname).href
	);
	const action = await import(pathToFileURL(new URL("../settings/recovery-key-actions.ts", CONSOLE_LIB).pathname).href);
	return {
		exportRecoveryKitAction: action.exportRecoveryKitAction,
		asCookie: (cookie, fn) => scope.run({ cookie }, fn),
		asRequest: (person, fn) => {
			const found = world.people?.[person];
			if (!found) throw new Error("this world has no seeded people");
			return scope.run({ cookie: found.sessionCookie }, fn);
		},
		peopleActions: async () =>
			(await import(
				pathToFileURL(new URL("../settings/people/people-actions.ts", CONSOLE_LIB).pathname).href
			)) as PeopleActionsModule,
		asSession: (cookie, fn) => scope.run({ cookie }, fn),
		asSessionAt: (cookie, host, fn) => scope.run({ cookie, host }, fn),
		refClient,
		bootstrap,
		ownerToken,
	};
}
