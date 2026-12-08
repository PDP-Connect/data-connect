// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The layouts the reference product ships, and the base the reference server writes its staged consent address on
 * in each. Plain data with no imports: the reference test derives `base` from the server's own resolvers, and the
 * console page test renders the real writer's output on the same bases, so the two cannot drift apart.
 *
 * `base` is not always the host the owner's browser has open on the console (another container, the server's own
 * port), which is why the console links its own `/consent` path rather than the offered host.
 */
export interface ConsentLinkLayout {
  /** Host the server sees on the request that stages the grant request (the console calls the server directly). */
  readonly asHost: string;
  /** The base the server writes its consent address on. */
  readonly base: string;
  /** Origin of the console when it is the reference origin; null when the environment names it instead. */
  readonly consoleOrigin: string | null;
  /** Environment the server starts with. */
  readonly env: Readonly<Record<string, string>>;
  readonly name: string;
}

export const CONSENT_LINK_LAYOUTS: readonly ConsentLinkLayout[] = [
  {
    asHost: "127.0.0.1:41500",
    base: "http://127.0.0.1:41000",
    consoleOrigin: "http://127.0.0.1:41000",
    env: {},
    name: "desktop app: console and server on two loopback ports",
  },
  {
    asHost: "127.0.0.1:7662",
    base: "http://localhost:7662",
    consoleOrigin: null,
    env: { PDPP_REFERENCE_MODE: "composed", PDPP_REFERENCE_ORIGIN: "http://localhost:7662" },
    name: "Docker Core: one container, one public origin",
  },
  {
    asHost: "reference:7662",
    base: "https://vault.example.com",
    consoleOrigin: null,
    env: { PDPP_REFERENCE_MODE: "composed", PDPP_REFERENCE_ORIGIN: "https://vault.example.com" },
    name: "hosted behind a public origin or proxy",
  },
  {
    asHost: "reference:7662",
    base: "http://reference:7662",
    consoleOrigin: null,
    env: { PDPP_REFERENCE_MODE: "composed", PDPP_REFERENCE_ORIGIN: "http://localhost:3002" },
    name: "compose with the console in its own container on localhost:3002",
  },
  {
    asHost: "127.0.0.1:7662",
    base: "http://127.0.0.1:7662",
    consoleOrigin: null,
    env: {},
    name: "development: console on :3000, server on :7662, no public origin set",
  },
];
