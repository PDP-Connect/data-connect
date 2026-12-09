// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The recommended way and the Other ways list: a projection of the catalog.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { lastingWayToSetUp, recommendedWay, wayList, wayRow } from "./choose-way.ts";
import { offRemoteAccessConfig, validateRemoteAccessConfig } from "pdpp-reference-implementation/remote-access-config";
import { ONLY_THIS_COMPUTER, readerName, stableAddressNeeded, wayWords } from "./way-words.ts";
import { STOPPED_SENTENCE, TEMPORARY_STOPPED_SENTENCE, stoppedSentence } from "./route-display.ts";
import { formatDisclosures, pickUsage, shortFactLines } from "./prepare-remote-access.ts";
import { approvedWayWords, libraryWayFacts, projectCatalogFixture, projectRouteFixture, tailscaleFacts } from "./real-gozar-shapes.fixture.ts";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { canOpenOwnerPasswordWindowAction: async () => true, requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: {
    requestReachability: async () => {
      throw new Error("Use the test transport");
    },
  },
});

type Result = Awaited<ReturnType<typeof requestReachability>>;
type Call = { url: string; body?: Record<string, unknown> };
const ok = (data: unknown): Result => ({ ok: true, data });
const fail = (code: string): Result => ({ ok: false, ...publicError(code, "server words") });

// The closed-vocabulary scan of remote-access-copy.test.ts, plus raw status words.
const bannedPatterns = [/reachability/i, /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/i, /\b(?:installer|privilege|secrets|runtime|host)\.[a-z]/i, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, /detect-only|deferred|admitted|action-required/i];
const bannedIn = (text: string) => bannedPatterns.filter((pattern) => pattern.test(text)).map(String);

const known = <T,>(value: T) => ({ known: true as const, value });
const notKnown = (reason: string) => ({ known: false as const, reason });
const stable = { addressStability: known("stable") };
const available = { reason: "admitted", state: "available" };
// "present" here is a prerequisite the host observed with a version: positive evidence. The real catalog shape is in real-gozar-shapes.fixture.ts.
const prerequisite = (id: string, state: string) => ({ id, label: id, observedAt: "x", remedy: null, state, version: state === "present" ? { known: true, value: "1.80.0" } : { known: false, reason: "n" } });
const way = (providerId: string, over: Record<string, unknown> = {}) => ({
  providerId,
  ...libraryWayFacts(providerId),
  label: `Label ${providerId}`,
  // The reach each way declares in the dependency's own definition.
  reach: ({ lan: "lan", "tailscale-private": "tailnet", "own-address": "unknown" } as Record<string, string>)[providerId] ?? "internet",
  transport: "https",
  availability: { session: available, durable: available },
  configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
  facts: [],
  prerequisites: [],
  ...over,
});
const tailscale = (setup: string, extra: string[] = []) => [
  prerequisite("local-setup", setup),
  ...extra.map((state) => prerequisite("funnel", state)),
];
// In the library's own order: the page lists ways in the order the catalog gives them.
const ids = [
  "localhost-run",
  "tailscale-funnel",
  "own-address",
  "cloudflare-named",
  "ngrok-https-edge",
  "tunnl-gg",
  "tailscale-private",
  "lan",
  "ngrok-tls-passthrough",
];
const detectOnly = way("ngrok-tcp-passthrough", {
  availability: { session: { reason: "deferred by Lead", state: "detect-only" } },
});
function catalogWith(tailscaleState: { setup: string; extra?: string[] }) {
  const providers = ids.map((id) =>
    id.startsWith("tailscale-") ? way(id, { prerequisites: tailscale(tailscaleState.setup, tailscaleState.extra) }) : way(id)
  );
  return { catalogRevision: "c1", observedAt: "x", schemaVersion: 1, providers: [...providers, detectOnly] };
}
const noTailscale = catalogWith({ setup: "missing" });
const tailscaleReady = catalogWith({ setup: "present" });
const funnelBlocked = catalogWith({ setup: "present", extra: ["denied"] });
const caps = {};
type Inv = Parameters<typeof recommendedWay>[0];
const inv = (value: unknown) => value as Inv;
/** Every listed row, in the order the page shows them. */
const allRows = (inventory: Inv, options: Parameters<typeof wayList>[2] = {}) => {
  const { featured, more } = wayList(inventory, caps, options);
  return [...featured, ...more];
};

test("the console skips a session lifetime the server cannot run", () => {
  const provider = inv({ providers: [way("localhost-run", {
    availability: { session: available, attached: available },
  })] }).providers[0]!;
  assert.equal(pickUsage(provider, caps), "session");
  assert.equal(pickUsage(provider, { "runtime.session": { known: true, value: false } }), "attached");
});

test("without Tailscale the temporary address is recommended", () => {
  assert.equal(recommendedWay(inv(noTailscale), caps)?.providerId, "localhost-run");
});

// The two reasons the server refuses a saved local-network-only setting name the way exactly as the picker does, and say
// nothing about a "LAN", a "private range" or an address "detected".
test("the local-network-only refusals use the way's title from the picker", () => {
  // The title the picker shows for the library's local-network way, read through the picker row itself.
  const name = wayRow(way("lan") as never, caps).title;
  assert.equal(name, approvedWayWords.lan.title);
  const attempt = (lanHost: string | null) =>
    validateRemoteAccessConfig({ ...offRemoteAccessConfig(), posture: "my_devices_only", my_devices_only: lanHost === null ? null : { lan_host: lanHost } });
  const missing = attempt(null);
  const publicAddress = attempt("203.0.113.9");
  assert.ok(!missing.ok && !publicAddress.ok);
  assert.equal(missing.message, `“${name}” needs this computer's address on your network, and DataConnect could not find one.`);
  assert.equal(publicAddress.message, `“${name}” works only with an address on your own network. The address DataConnect found is a public one.`);
  for (const result of [missing, publicAddress]) assert.doesNotMatch(result.message, /LAN|private range|detected|my devices/i);
  assert.ok(attempt("192.168.1.20").ok, "an address on the person's own network is still accepted");
});

test("the private Tailscale way names its network and says who can connect, never \"my devices only\"", () => {
  const row = allRows(inv(tailscaleReady)).find((item) => item.providerId === "tailscale-private")!;
  assert.equal(row.title, "Tailscale · your Tailscale network");
  assert.equal(row.line, "Anyone your Tailscale network's access rules allow can connect. On a shared network, that can include other people.");
  assert.doesNotMatch(`${row.title} ${row.line}`, /devices only/i);
});

test("the stable hosted address names its account requirement", () => {
  const row = allRows(inv(noTailscale)).find((item) => item.providerId === "tunnl-gg");
  assert.equal(row?.line, "Free. Needs a free tunnl.gg account. Keeps the same address.");
});

test("Tailscale being ready never moves it or selects it: the temporary address stays first and selected", () => {
  for (const catalog of [noTailscale, tailscaleReady, funnelBlocked]) {
    assert.equal(recommendedWay(inv(catalog), caps)?.providerId, "localhost-run");
    assert.deepEqual(wayList(inv(catalog), caps).featured.map((row) => row.providerId), ["localhost-run", "tailscale-funnel", "own-address"]);
  }
});

// The real catalog cannot tell a signed-out daemon from a signed-in one, so only a way the owner already set up is recommended.
function withTailscaleFacts(prerequisites: unknown[]) {
  const providers = ids.map((id) => (id.startsWith("tailscale-") ? way(id, { prerequisites }) : way(id)));
  return inv({ catalogRevision: "c1", observedAt: "x", schemaVersion: 1, providers });
}
test("with real Tailscale facts, a way that needs a sign-in is not recommended over one that needs none", () => {
  for (const [name, facts] of [
    ["not running", tailscaleFacts.notRunning],
    ["not installed", tailscaleFacts.notInstalled],
    ["running, signed out", tailscaleFacts.signedOut],
  ] as const) {
    assert.equal(recommendedWay(withTailscaleFacts([...facts]), caps)?.providerId, "localhost-run", name);
  }
});

test("with real Tailscale facts, signed in, the temporary address is still the one selected", () => {
  const signedIn = withTailscaleFacts([...tailscaleFacts.signedIn]);
  assert.equal(recommendedWay(signedIn, caps)?.providerId, "localhost-run");
});

test("Tailscale with Funnel blocked is not recommended and its row shows the missing step", () => {
  assert.equal(recommendedWay(inv(funnelBlocked), caps)?.providerId, "localhost-run");
  const rows = allRows(inv(funnelBlocked));
  const row = rows.find((item) => item.providerId === "tailscale-funnel")!;
  assert.equal(row.usable, false);
  // RAISE rule 4: the account-specific step is described without the protocol name.
  assert.match(row.missing!.text, /Your account needs another step/);
  assert.doesNotMatch(row.missing!.text, /Funnel/);
  assert.deepEqual(rows.slice(0, 3).map((item) => item.providerId), ["localhost-run", "tailscale-funnel", "own-address"], "a blocked way keeps its place");
});

test("a missing Tailscale app shows Get Tailscale", () => {
  const row = allRows(inv(noTailscale)).find((item) => item.providerId === "tailscale-funnel")!;
  assert.match(row.missing!.text, /Needs the Tailscale app/);
  assert.equal(row.missing!.link!.label, "Get Tailscale");
});

test("three ways up front in a fixed order, the rest under More ways, no development row, and no code in any text", () => {
  const { featured, more } = wayList(inv(tailscaleReady), caps);
  assert.deepEqual(featured.map((row) => row.providerId), ["localhost-run", "tailscale-funnel", "own-address"]);
  assert.deepEqual(more.map((row) => row.providerId), ["cloudflare-named", "ngrok-https-edge", "tunnl-gg", "tailscale-private", "lan", "ngrok-tls-passthrough"]);
  const rows = [...featured, ...more];
  assert.ok(!rows.some((row) => row.providerId === "ngrok-tcp-passthrough"), "detect-only row hidden");
  for (const row of rows) {
    const text = [row.title, row.line, row.missing?.text ?? ""].join(" ");
    assert.deepEqual(bannedIn(text), [], text);
    assert.doesNotMatch(text, /detect-only|deferred|admitted|action-required|unsupported|[a-z]+-[a-z]+-[a-z]+/);
  }
});

test("the first three ways read as the design says", () => {
  const [temporary, kept, own] = wayList(inv(tailscaleReady), caps, { assistant: "ChatGPT" }).featured;
  assert.equal(temporary!.title, "Temporary address");
  assert.equal(temporary!.line, "Free. No account. For a quick test only: the address can stop working within minutes.");
  assert.doesNotMatch(temporary!.line, /restarts/);
  assert.equal(kept!.line, "Free account. Keeps the same address.");
  assert.equal(own!.title, "Your own address");
});

test("readiness never reorders the list", () => {
  const order = (catalog: unknown) => allRows(inv(catalog)).map((row) => row.providerId);
  assert.deepEqual(order(noTailscale), order(tailscaleReady));
  assert.deepEqual(order(funnelBlocked), order(tailscaleReady));
});

test("an assistant that runs on the internet is offered only ways that declare a reach the internet can open", () => {
  const rows = allRows(inv(tailscaleReady), { assistantReach: "internet" });
  assert.ok(!rows.some((row) => row.providerId === "lan" || row.providerId === "tailscale-private"), rows.map((row) => row.providerId).join());
  const own = way("own-address", stable);
  const withOwn = inv({ ...tailscaleReady, providers: [way("localhost-run"), own, way("lan")] });
  assert.deepEqual(allRows(withOwn, { assistantReach: "internet" }).map((row) => row.providerId), ["own-address", "localhost-run"], "an own address declares no reach and stays; the temporary address is last");
  assert.ok(allRows(withOwn).some((row) => row.providerId === "lan"), "with no assistant named, own-devices ways are listed");
  const lanOnly = inv({ ...tailscaleReady, providers: [way("lan")] });
  assert.equal(recommendedWay(lanOnly, caps, {}, { assistantReach: "internet" }), undefined, "never selected for an internet assistant");
});

test("a way this computer cannot run is not listed at all", () => {
  const broken = way("ngrok-https-edge", { availability: { session: { reason: "usage-not-supported", state: "unsupported" } } });
  const catalog = inv({ ...noTailscale, providers: [way("localhost-run"), broken] });
  assert.deepEqual(allRows(catalog).map((row) => row.providerId), ["localhost-run"]);
  assert.equal(wayRow(broken as never, caps).missing?.cannotRun, true);
});

// A catalog of the library's ten ways, each with the words it declares, sent through the server's own projection.
const libraryTen = () => projectCatalogFixture({
  ...noTailscale,
  providers: Object.keys(approvedWayWords).map((id) => way(id)),
}) as unknown as Inv;

test("the page lists the ways the library offers, in its order, with the way's own words and no others", () => {
  const rows = allRows(libraryTen());
  assert.deepEqual(rows.map((row) => row.providerId), [
    "localhost-run", "tailscale-funnel", "own-address", "cloudflare-named", "ngrok-https-edge",
    "tunnl-gg", "tailscale-private", "lan", "ngrok-tls-passthrough",
  ]);
  for (const row of rows) {
    const words = approvedWayWords[row.providerId as keyof typeof approvedWayWords];
    assert.equal(row.title, words.title, row.providerId);
    assert.equal(row.line, words.line, row.providerId);
    assert.doesNotMatch(`${row.title} ${row.line}`, /Label |gozar/i, row.providerId);
  }
  // The library does not offer the detect-only way: it is not listed, whatever its words say.
  assert.equal(rows.some((row) => row.providerId === "ngrok-tcp-passthrough"), false);
  // Three up front, the rest under "More ways".
  const { featured, more } = wayList(libraryTen(), caps);
  assert.deepEqual(featured.map((row) => row.providerId), ["localhost-run", "tailscale-funnel", "own-address"]);
  assert.equal(more.length, 6);
});

// The table above is a copy for hand-built rows. Each way's words are read from the installed library's
// own definition, so a library release that changes them fails here until the copy follows.
test("the words table is the installed relay library's own words, way by way", () => {
  const library = dirname(createRequire(import.meta.url).resolve("@tnunamak/gozar/package.json"));
  for (const [providerId, words] of Object.entries(approvedWayWords)) {
    const definition = JSON.parse(readFileSync(join(library, "adapters", "providers", providerId, "definition.json"), "utf8"));
    assert.deepEqual(definition.adapter.person, words, providerId);
  }
});

// "Only this computer" for the Tailscale public way rests on how the library starts Funnel: in its HTTPS mode,
// this computer's Tailscale ends TLS with a key made and kept on this computer, and Tailscale's relay passes the
// encrypted stream on without reading it (Tailscale's Funnel and HTTPS pages, cited in the PR that added this).
// A release that passes the stream through to the app, or ends TLS anywhere else, fails here until the words change.
test("the Tailscale public way names only this computer as its reader only while Funnel ends TLS on this computer", () => {
  const library = dirname(createRequire(import.meta.url).resolve("@tnunamak/gozar/package.json"));
  const recipe = JSON.parse(readFileSync(join(library, "adapters", "tailscale-funnel.definition.json"), "utf8")).definition;
  assert.equal(approvedWayWords["tailscale-funnel"].reader, "Only this computer");
  // The way started for a session: `tailscale funnel --https=<port>` ends TLS in this computer's Tailscale.
  assert.equal(recipe.recipes.create.program, "tailscale");
  assert.deepEqual(recipe.recipes.create.args.slice(0, 3), ["funnel", "--yes", "--https={port}"]);
  assert.equal(recipe.recipes.create.args.some((arg: string) => /^--(tcp|tls-terminated-tcp)\b/.test(arg)), false);
  // The way kept across restarts: the listener this computer's Tailscale serves is HTTPS, not a TCP pass-through.
  assert.deepEqual(recipe.durableRecipe.listener.tcp, { HTTPS: true });
  assert.equal(recipe.durableRecipe.listener.funnel, true);
});

// Design lead ruling on #1513: "Only this computer" is a claim, never a name. It is shown only as the answer to
// "Can read what passes through", and only where the way's own traffic facts back it; elsewhere the way is named.
// Design lead ruling 12-09 on the Tailscale ways: the answer is "this computer", without "only", and the line that
// said Tailscale can't read what passes through says instead that Tailscale carries it encrypted and the key that
// opens it stays on this computer. Tailscale's HTTPS page: "Your certificate's private key and your Let's Encrypt
// (ACME) account's private key are generated and stored locally" and "Tailscale never sees them"
// (https://tailscale.com/kb/1153/enabling-https). Its Funnel page: "Funnel relay servers do not decrypt the traffic
// between public devices and your device" (https://tailscale.com/docs/features/tailscale-funnel).
test("this computer is named as the reader only with its question, and only where the way's traffic facts back it", () => {
  const library = dirname(createRequire(import.meta.url).resolve("@tnunamak/gozar/package.json"));
  const traffic = (providerId: string) =>
    JSON.parse(readFileSync(join(library, "adapters", "providers", providerId, "definition.json"), "utf8")).adapter.capabilities.traffic;
  const review = (providerId: string, facts: Record<string, unknown>) => {
    const words = wayWords(libraryWayFacts(providerId));
    assert.ok(words, providerId);
    const candidate = { consent: { disclosures: { traffic: facts } }, facts: [] } as never;
    return formatDisclosures(candidate, words).lines;
  };
  const texts = (lines: ReturnType<typeof review>) => lines.map((line) => line.text);
  const answer =
    "Can read what passes through: this computer. Tailscale carries it encrypted. The key that opens it stays on this computer.";

  // The public way: the secure connection ends on this computer and the relay can't read it.
  const funnelLines = review("tailscale-funnel", traffic("tailscale-funnel"));
  const funnel = texts(funnelLines);
  assert.ok(funnel.includes(answer), funnel.join("\n"));
  assert.ok(!funnel.includes("Tailscale can't read what passes through."), funnel.join("\n"));
  // The short list above the button shows the answer whole, so "it" always follows what passes through.
  const short = shortFactLines(funnelLines);
  assert.ok(short);
  assert.equal(short.shown.find((line) => line.kind === "traffic")?.text, answer);

  // The private way says the same reader, but its facts make no claim about who can read: no line about it at all.
  const tailnet = texts(review("tailscale-private", traffic("tailscale-private")));
  assert.ok(!tailnet.some((line) => /read what passes through|can see what passes through/u.test(line)), tailnet.join("\n"));
  assert.ok(!tailnet.includes(answer), tailnet.join("\n"));

  // Facts that do not back the claim never show it.
  for (const facts of [
    { tlsTermination: "provider", providerCanReadPayload: false },
    { tlsTermination: "endpoint", providerCanReadPayload: true },
    { tlsTermination: "unknown", providerCanReadPayload: null },
    {},
  ]) assert.ok(!texts(review("tailscale-funnel", facts)).includes(answer), JSON.stringify(facts));

  // Anywhere, the claim never stands alone or starts a sentence, and no line says "only this computer".
  for (const lines of [funnel, tailnet]) {
    for (const text of lines) {
      assert.ok(!text.startsWith(ONLY_THIS_COMPUTER), text);
      assert.ok(!/only this computer/iu.test(text), text);
    }
  }
  assert.equal(readerName(wayWords(libraryWayFacts("tailscale-funnel"))), "Tailscale");
  assert.equal(readerName(wayWords(libraryWayFacts("ngrok-https-edge"))), "ngrok");
});

// Design lead ruling 6 on remote access: where a way makes no claim about who can read what passes through, the
// review shows no line about it. A claim is the library's own (forward-policy): whether the service can read the
// traffic, yes or no, with the secure connection ending at the service or at this computer. "unknown" is never
// listed as if it were a reader.
test("the review says who can read only where the way claims it, names the service, and never lists unknown", () => {
  const library = dirname(createRequire(import.meta.url).resolve("@tnunamak/gozar/package.json"));
  const facts = (providerId: string) =>
    JSON.parse(readFileSync(join(library, "adapters", "providers", providerId, "definition.json"), "utf8")).adapter.capabilities.traffic;
  const review = (providerId: string) => {
    const words = wayWords(libraryWayFacts(providerId));
    assert.ok(words, providerId);
    const candidate = { consent: { disclosures: { traffic: facts(providerId) } }, facts: [] } as never;
    return formatDisclosures(candidate, words).lines;
  };
  const traffic = (providerId: string) => review(providerId).filter((line) => line.kind === "traffic").map((line) => line.text);

  // No claim: the local network (where the connection ends is unknown), Tailscale's own network (the service's
  // reading is not said), a hand-set address and ngrok's network address show no traffic line at all.
  for (const providerId of ["lan", "tailscale-private", "own-address", "ngrok-tcp-passthrough"]) {
    assert.deepEqual(traffic(providerId), [], providerId);
  }
  // In particular, nobody on the local network is said to be unable to read an unencrypted connection.
  assert.ok(!review("lan").some((line) => /local network can't read/u.test(line.text)));

  // A claim: the service is the subject, and its readers are listed; an "unknown" entry is not.
  const funnel = traffic("tailscale-funnel");
  assert.ok(funnel.some((text) => text.includes("Tailscale carries it encrypted.")), funnel.join("\n"));
  assert.ok(funnel.includes("These can read your traffic: this device (local tailscaled)."), funnel.join("\n"));
  const cloudflare = traffic("cloudflare-named");
  assert.ok(cloudflare.includes("Cloudflare can see what passes through."), cloudflare.join("\n"));
  assert.ok(cloudflare.includes("The secure connection ends at the service, not at your device."), cloudflare.join("\n"));
  for (const providerId of ["tailscale-funnel", "ngrok-tls-passthrough", "cloudflare-named", "localhost-run", "ngrok-https-edge", "tunnl-gg"]) {
    for (const text of traffic(providerId)) assert.ok(!/\bunknown\b/u.test(text), `${providerId}: ${text}`);
  }

  // The short list above the button still sums up a way that makes no claim, with no traffic line in it.
  for (const providerId of ["tailscale-private", "own-address"]) {
    const short = shortFactLines(review(providerId));
    assert.ok(short, providerId);
    assert.ok(!short.shown.some((line) => line.kind === "traffic"), providerId);
  }
});

test("a way whose words or offer the library leaves unknown is listed under no name", () => {
  const unknown = { known: false as const, reason: "not-declared" };
  const field = (name: string) => ({ ...libraryWayFacts("lan").person, [name]: unknown });
  const project = (over: Record<string, unknown>) => allRows(projectCatalogFixture({ ...noTailscale, providers: [way("lan", over)] }) as unknown as Inv).map((row) => row.providerId);
  assert.deepEqual(project({}), ["lan"]);
  for (const name of ["title", "line", "sentenceName", "reader"]) assert.deepEqual(project({ person: field(name) }), [], `${name} unknown`);
  assert.deepEqual(project({ person: undefined }), [], "the library sent no words");
  assert.deepEqual(project({ offered: { known: false, reason: "not-declared" } }), [], "offered unknown");
  assert.deepEqual(project({ offered: { known: true, value: false } }), [], "offered false");
  assert.deepEqual(project({ offered: undefined }), [], "no offer fact");
  // The library's own label and id never stand in for a name.
  const rows = allRows(projectCatalogFixture({ ...noTailscale, providers: [way("not-a-known-way", { person: field("title"), label: "Gozar thing" })] }) as unknown as Inv);
  assert.deepEqual(rows, []);
});

test("a way the library words and offers is listed with no change to the app", () => {
  const made = { title: known("Made-up way"), line: known("Free. Made up."), sentenceName: known("the made-up way"), reader: known("The made-up service") };
  const rows = allRows(projectCatalogFixture({ ...noTailscale, providers: [way("made-up-way", { person: made, offered: known(true) })] }) as unknown as Inv);
  assert.deepEqual(rows.map((row) => [row.providerId, row.title, row.line]), [["made-up-way", "Made-up way", "Free. Made up."]]);
});

test("the two ngrok passthrough ways have distinct plain names and facts", () => {
  // RAISE rule 4: the two alternatives use distinct plain words.
  const rows = allRows(inv({ ...noTailscale, providers: [way("ngrok-tls-passthrough"), way("ngrok-tcp-passthrough", { offered: known(true) })] }));
  const tls = rows.find((row) => row.providerId === "ngrok-tls-passthrough");
  const tcp = rows.find((row) => row.providerId === "ngrok-tcp-passthrough");
  assert.ok(tls);
  assert.ok(tcp);

  assert.notEqual(tls.title, tcp.title);
  assert.equal(tls.title, "ngrok encrypted web address");
  assert.equal(tls.line, "Needs an ngrok account. Check your plan for cost. The connection stays encrypted until it reaches this computer.");
  assert.equal(tcp.title, "ngrok network address");
  assert.equal(tcp.line, "Needs an ngrok account. Check your plan for cost. Uses an address without a domain name. Whether the connection stays encrypted on the way is not known.");
});

test("a missing prerequisite the owner can supply during setup does not block the way", () => {
  // Real 0.5.1 shape for managed Cloudflare with the connector installed: the
  // saved credential is missing, with a remedy (the token the setup asks for).
  const attached = { attached: { reason: "provider-action-required", state: "action-required" } };
  const remedy = { id: "token", kind: "provide-secret", label: "Tunnel token" };
  const managed = way("cloudflare-named", {
    availability: attached,
    prerequisites: [prerequisite("connector-binary", "present"), { ...prerequisite("credential", "missing"), remedy }],
  });
  const noRemedy = way("ngrok-https-edge", { availability: attached, prerequisites: [prerequisite("binary", "missing")] });
  const rows = allRows(inv({ ...noTailscale, providers: [managed, noRemedy] }));
  const cloudflare = rows.find((row) => row.providerId === "cloudflare-named")!;
  assert.equal(cloudflare.usable, true);
  assert.equal(cloudflare.missing, null);
  const blocked = rows.find((row) => row.providerId === "ngrok-https-edge")!;
  assert.equal(blocked.usable, false, "a missing program with no remedy still blocks");
  const link = { ...remedy, kind: "open-url", href: "https://example.invalid/" };
  const viaLink = way("cloudflare-named", { availability: attached, prerequisites: [{ ...prerequisite("credential", "missing"), remedy: link }] });
  const linkRow = allRows(inv({ ...noTailscale, providers: [viaLink] }))[0]!;
  assert.equal(linkRow.usable, false, "a remedy the owner cannot type here still blocks");
  assert.equal(
    recommendedWay(inv({ ...noTailscale, providers: [managed] }), caps)?.providerId,
    "cloudflare-named",
    "still the fallback when nothing else can run"
  );
});

test("a way that still needs setup is not selected over one that needs none", () => {
  const attached = { attached: { reason: "provider-action-required", state: "action-required" } };
  const remedy = { id: "token", kind: "provide-secret", label: "Tunnel token" };
  const managed = way("cloudflare-named", { availability: attached, prerequisites: [{ ...prerequisite("credential", "missing"), remedy }] });
  const providers = [managed, way("own-address")];
  const blocks = { "cloudflare-named": { text: "Setup needed." } };
  assert.equal(recommendedWay(inv({ ...noTailscale, providers }), caps, blocks)?.providerId, "own-address");
});

test("a way the host cannot run says so in plain words", () => {
  const broken = way("ngrok-https-edge", { availability: { session: { reason: "usage-not-supported", state: "unsupported" } } });
  const row = wayRow(broken as never, caps);
  assert.equal(row.usable, false);
  assert.equal(row.missing!.text, "Can't run on this computer.");
});

test("the unavailable row names the server on a self-hosted install", () => {
  const broken = way("lan", { availability: { session: { reason: "usage-not-supported", state: "unsupported" } } });
  const inventory = inv({ ...noTailscale, providers: [broken] });
  const row = wayRow(inventory.providers[0]!, caps, {}, "server");
  assert.equal(row.missing?.text, "Can't run on this server.");
});

test("ngrok explains which observed requirements are missing", () => {
  for (const [credential, domain, message] of [
    ["missing", "missing", "Needs an ngrok account token and an ngrok domain."],
    ["missing", "present", "Needs an ngrok account token."],
    ["present", "missing", "Needs an ngrok domain."],
    ["unknown", "unknown", "This way needs another step before it can work."],
  ] as const) {
    const ngrok = way("ngrok-https-edge", { prerequisites: [
      { ...prerequisite("guided-setup", "missing"), remedy: { id: "ngrok-setup", kind: "gozar-runs" } },
      { ...prerequisite("credential", credential), remedy: { id: "auth", kind: "provide-secret" } },
      { ...prerequisite("domain", domain), remedy: { id: "reserved-domain", kind: "provide-value" } },
    ] });
    const row = allRows(inv({ ...noTailscale, providers: [ngrok] }))[0]!;
    assert.equal(row.usable, false);
    assert.equal(row.missing?.text, message);
  }
});

// ---------- the screen ----------

const draft = (id: string) => ({ draftId: id, configuration: { revision: "r2", actions: [], inputRequirements: [], values: {}, credentials: {} } });
async function withScreen<T>(
  catalog: unknown,
  run: (screen: {
    calls: Call[];
    container: Element;
    press: (label: RegExp) => Promise<void>;
    text: () => string;
    settle: () => Promise<void>;
  }) => Promise<T>,
  draftFor: (providerId: string) => unknown = (providerId) => draft(`d-${providerId}`),
  route: (path: string, body?: Record<string, unknown>) => Result | undefined = () => undefined
): Promise<T> {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const calls: Call[] = [];
  const candidate = (providerId: string) => ({
    providerId,
    display: { label: providerId, description: "", needs: "" },
    consentFactsDigest: "d",
    expiresAt: "2999-01-01T00:00:00.000Z",
    eligible: true,
    facts: [],
    consent: {
      consentFactsDigest: "d",
      scope: { kind: "route", query: { target: "127.0.0.1:1", expectedOrigin: null, usage: { kind: "session", lifetimeMs: 3_600_000 } } },
      facts: [],
      disclosures: { traffic: { providerCanReadPayload: true }, cost: { kind: "free", summary: "Free" }, address: { stability: "ephemeral" } },
    },
  });
  const request = (async (url: string, body?: Record<string, unknown>) => {
    calls.push({ url, ...(body ? { body } : {}) });
    const path = url.split("?")[0]!;
    const routed = route(path, body);
    if (routed) return routed;
    if (path === "/catalog") return ok(catalog);
    if (path === "/state") return ok({ routes: [], reasons: {}, starting: false, services: [] });
    if (path === "/host-settings") return ok({ known: false, reason: "unavailable" });
    if (path === "/host-capabilities") return ok({ "host.platform": { known: true, value: "linux" } });
    if (path === "/drafts") return ok(draftFor(String(body?.providerId)));
    if (path.endsWith("/commit")) return ok(draft("x").configuration);
    if (path.endsWith("/review")) {
      const providerId = path.split("/")[2]!.slice(2);
      return ok({ id: `rev-${providerId}`, kind: "route", candidate: candidate(providerId) });
    }
    return fail("route_not_found");
  }) as typeof requestReachability;
  const settle = () => act(async () => {});
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test" })));
    await settle();
    return await run({
      calls,
      container,
      settle,
      text: () => container.textContent ?? "",
      press: async (label) => {
        const button = [...container.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
        assert.ok(button, `no button matching ${label}`);
        await act(async () => button.click());
        await settle();
      },
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}
const mutating = (calls: Call[]) => calls.filter((call) => call.url.startsWith("/operations") || call.url.includes("/approve"));
// Every request that changes the host for one way: its draft, actions, commit and setup.
const changesHostFor = (calls: Call[], providerId: string) =>
  calls.filter(
    (call) =>
      /^\/(setups|drafts)$|\/(actions|commit)\b/.test(call.url.split("?")[0]!) &&
      (call.body?.providerId === providerId || call.url.includes(`d-${providerId}/`))
  );

test("one list retains every former alternative and marks the selected way", async () => {
  await withScreen(noTailscale, async ({ container, text }) => {
    const list = container.querySelector("[aria-label='Choose a way']")!;
    assert.ok(list);
    const radios = [...list.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    const expected = allRows(inv(noTailscale)).map(row => row.providerId).sort();
    assert.deepEqual(radios.map(radio => radio.value).sort(), expected);
    assert.equal(radios.filter(radio => radio.checked).length, 1);
    assert.match(list.textContent!, /Temporary address/);
    assert.match(text(), /Needs the Tailscale app, signed in/);
    assert.deepEqual([...list.querySelectorAll<HTMLInputElement>(":scope > label input")].map(radio => radio.value), ["localhost-run", "tailscale-funnel", "own-address"], "three up front");
    assert.match(list.querySelector("details summary")!.textContent!, /^More ways$/);
    assert.deepEqual(bannedIn(list.textContent!), []);
  });
});

test("choosing another way prepares that way and never approves without the click", async () => {
  await withScreen(tailscaleReady, async ({ calls, container,  text, settle }) => {
    assert.match(container.querySelector("[aria-label='Choose a way'] input:checked")!.closest("label")!.textContent!, /Temporary address/);
    assert.ok(container.querySelector("[aria-label='Choose a way']"));
    const radio = [...container.querySelectorAll("label")].find((node) => /^\s*Cloudflare/.test(node.textContent ?? ""))!.querySelector("input")!;
    const before = calls.filter((call) => call.url === "/drafts").length;
    await act(async () => radio.click());
    await settle();
    const drafts = calls.filter((call) => call.url === "/drafts");
    assert.equal(drafts.length, before + 1, "one new draft for the chosen way");
    assert.equal(drafts.at(-1)!.body?.providerId, "cloudflare-named");
    assert.deepEqual(mutating(calls), []);
    // After the click, nothing positive goes to the way that was left.
    const afterClick = calls.slice(calls.findIndex((call) => call.body?.providerId === "cloudflare-named"));
    assert.deepEqual(changesHostFor(afterClick, "tailscale-funnel"), []);
    assert.match(text(), /Turn on remote access/);
    await act(async () => radio.click());
    await settle();
    assert.deepEqual(mutating(calls), []);
  });
});

test("choosing a way that needs a token shows an empty token field and sends no value", async () => {
  const attached = { attached: { reason: "provider-action-required", state: "action-required" } };
  const token = {
    id: "token",
    kind: "provide-secret",
    label: "Tunnel token",
    secretLabel: "Tunnel token",
    digest: "token-digest",
    disclosure: { revision: "1", text: "", links: [] },
    consent: {
      consentFactsDigest: "token-facts",
      facts: [],
      disclosures: { action: {} },
      scope: { kind: "setup", actionId: "token", actionDigest: "token-digest", disclosureRevision: "1" },
    },
  };
  const managed = way("cloudflare-named", {
    availability: attached,
    prerequisites: [prerequisite("connector-binary", "present"), { ...prerequisite("credential", "missing"), remedy: token }],
  });
  const catalog = { ...noTailscale, providers: noTailscale.providers.map((item) => (item.providerId === "cloudflare-named" ? managed : item)) };
  const needsToken = (providerId: string) =>
    providerId === "cloudflare-named"
      ? {
          draftId: `d-${providerId}`,
          configuration: {
            revision: "r2",
            actions: [token],
            inputRequirements: [{ actionId: "token", id: "token", label: "Tunnel token", secret: true }],
            values: {},
            credentials: {},
          },
        }
      : draft(`d-${providerId}`);
  await withScreen(
    catalog,
    async ({ calls, container,  settle }) => {
      assert.ok(container.querySelector("[aria-label='Choose a way']"));
      const label = [...container.querySelectorAll("label")].find((node) => /^\s*Cloudflare/.test(node.textContent ?? ""))!;
      const radio = label.querySelector("input")!;
      assert.equal(radio.disabled, false, "the way can be chosen");
      await act(async () => radio.click());
      await settle();
      const field = container.querySelector<HTMLInputElement>("input[type='password'], input[autocomplete='off'][type='text']");
      assert.ok(field, `no token field: ${container.textContent}`);
      assert.equal(field.value, "");
      assert.ok(!calls.some((call) => JSON.stringify(call.body ?? {}).includes("secret")), "no value was sent");
      assert.deepEqual(mutating(calls), []);
    },
    needsToken
  );
});

test("choosing managed Cloudflare reserves its sign-in step and shows an empty token field", async () => {
  // Real 0.5.1 shape: the first action is a provide-secret with a step, so the console reserves a
  // setup operation for it, and the token is typed into that operation's card.
  const attached = { attached: { reason: "provider-action-required", state: "action-required" } };
  const remedy = { id: "token", kind: "provide-secret", label: "Tunnel token" };
  const managedToken = {
    id: "managed-api-token",
    kind: "provide-secret",
    label: "Authorize managed Cloudflare setup",
    secretLabel: "Scoped Cloudflare API token",
    required: true,
    digest: "managed-digest",
    disclosure: { revision: "1", text: "Managed setup uses separate approvals.", links: [] },
    step: { actor: "owner", verification: "provider", purpose: "authorize", permission: { id: "managed-api-token", label: "Authorize managed Cloudflare setup" } },
    consent: {
      consentFactsDigest: "managed-facts",
      facts: [],
      disclosures: { action: {} },
      scope: { kind: "setup", actionId: "managed-api-token", actionDigest: "managed-digest", disclosureRevision: "1" },
    },
  };
  const managed = way("cloudflare-named", {
    availability: attached,
    prerequisites: [prerequisite("connector-binary", "present"), { ...prerequisite("credential", "missing"), remedy }],
  });
  const catalog = { ...noTailscale, providers: noTailscale.providers.map((item) => (item.providerId === "cloudflare-named" ? managed : item)) };
  const needsAuthorization = (providerId: string) =>
    providerId === "cloudflare-named"
      ? {
          draftId: "d-cloudflare-named",
          configuration: {
            revision: "r2",
            actions: [managedToken],
            inputRequirements: [{ actionId: "token", id: "token", label: "Tunnel token", secret: true }],
            values: {},
            credentials: {},
          },
        }
      : draft(`d-${providerId}`);
  let reserved = false;
  const setupView = {
    operationId: "op-cf",
    revision: 1,
    state: "authorization-required",
    resources: [],
    evidence: { known: false },
    scope: { providerId: "cloudflare-named", draftId: "d-cloudflare-named", configurationRevision: "r2" },
    nextAction: managedToken,
  };
  const route = (path: string): Result | undefined => {
    if (path === "/setups") {
      reserved = true;
      return ok({ operationId: "op-cf" });
    }
    if (path === "/state" && reserved) {
      const setup = { operationId: "op-cf", actionId: "managed-api-token", expectedConfigurationRevision: "r2" };
      const service = { providerId: "cloudflare-named", providerLabel: "Cloudflare Tunnel", draftId: "d-cloudflare-named", usage: "attached", committed: false, setup };
      return ok({ routes: [], reasons: {}, starting: false, services: [service] });
    }
    if (path === "/setup-operations/op-cf") return ok(setupView);
    return undefined;
  };
  await withScreen(
    catalog,
    async ({ calls, container,  settle }) => {
      assert.ok(container.querySelector("[aria-label='Choose a way']"));
      const radio = [...container.querySelectorAll("label")].find((node) => /^\s*Cloudflare/.test(node.textContent ?? ""))!.querySelector("input")!;
      assert.equal(radio.disabled, false, "the way can be chosen");
      await act(async () => radio.click());
      await settle();
      await settle();
      const setups = calls.filter((call) => call.url === "/setups");
      assert.equal(setups.length, 1, "one setup reserved");
      const { attemptId, ...asked } = setups[0]!.body as Record<string, unknown>;
      assert.match(String(attemptId), /^[A-Za-z0-9_-]{1,64}$/, "the request carries the attempt's own id");
      assert.deepEqual(asked, {
        providerId: "cloudflare-named",
        draftId: "d-cloudflare-named",
        actionId: "managed-api-token",
        expectedConfigurationRevision: "r2",
        usage: "attached",
      });
      const card = container.querySelector("section[aria-label='Details for Cloudflare']");
      assert.ok(card, `no token card: ${container.textContent}`);
      const field = card.querySelector<HTMLInputElement>(".rr-g-field input[type='password']");
      assert.ok(field, "the card asks for the token in a hidden field");
      assert.match(card.querySelector(`label[for="${field.id}"]`)!.textContent!, /Scoped Cloudflare API token/);
      assert.equal(field.value, "");
      const save = [...card.querySelectorAll("button")].find((node) => node.textContent === "Save token");
      assert.equal(save?.disabled, true, "nothing can be sent while the field is empty");
      // Only reads and the reservation went out: no value, no approval, no start.
      const sent = calls.filter((call) => call.body !== undefined && ("secret" in call.body || "value" in call.body));
      assert.deepEqual(sent, []);
      assert.deepEqual(mutating(calls), []);
      const setupWrites = calls.filter((call) => /^\/setup-operations\/op-cf\/./.test(call.url.split("?")[0]!));
      assert.deepEqual(setupWrites, [], "no action was taken on the setup");
    },
    needsAuthorization,
    route
  );
});

for (const row of allRows(inv(tailscaleReady))) {
  test(`single list preserves selection of ${row.providerId}`, async () => {
    await withScreen(tailscaleReady, async ({ container, calls, settle }) => {
      const radio = container.querySelector<HTMLInputElement>(
        `input[type=radio][value="${row.providerId}"]`
      )
      assert.ok(radio)
      assert.equal(radio.disabled, !row.usable)
      if (row.usable) {
        await act(async () => radio.click())
        await settle()
        assert.equal(radio.checked, true)
        assert.ok(
          calls.some(
            call =>
              call.url === "/drafts" && call.body?.providerId === row.providerId
          )
        )
        assert.deepEqual(mutating(calls), [])
      }
    })
  })
}

// R19: an assistant on the internet keeps the address it was given. The temporary address's name changes within minutes.
const forAssistant = { assistantReach: "internet" } as const;

test("for an internet assistant the temporary address is never recommended while a way that keeps its address is ready", () => {
  const ready = withTailscaleFacts([...tailscaleFacts.signedIn]);
  assert.equal(recommendedWay(ready, caps, {}, forAssistant)?.providerId, "tailscale-funnel");
  assert.equal(recommendedWay(ready, caps)?.providerId, "localhost-run", "outside an assistant step nothing changes");
});

test("for an internet assistant with no ready way that keeps its address, nothing is recommended, not the temporary address", () => {
  for (const catalog of [noTailscale, funnelBlocked]) {
    const inventory = inv({ ...catalog, providers: catalog.providers.filter((item) => !["own-address", "cloudflare-named", "ngrok-https-edge", "tunnl-gg", "ngrok-tls-passthrough"].includes(item.providerId)) });
    assert.equal(recommendedWay(inventory, caps, {}, forAssistant), undefined);
    const rows = allRows(inventory, forAssistant);
    assert.ok(rows.some((row) => row.providerId === "tailscale-funnel"), "the way that keeps an address is listed");
    assert.equal(rows.at(-1)!.providerId, "localhost-run", "the temporary address is last");
  }
});

test("for an internet assistant the temporary address sits last under Other ways with the long line, named from the page's own data", () => {
  const { featured, more } = wayList(inv(tailscaleReady), caps, { ...forAssistant, assistant: "Claude" });
  assert.ok(!featured.some((row) => row.providerId === "localhost-run"), "never up front");
  assert.equal(featured.length, 3);
  assert.equal(more.at(-1)!.providerId, "localhost-run");
  assert.equal(more.at(-1)!.line, "Free. No account. For a quick test only: the address can stop working within minutes. You then have to add the new address to Claude.");
  const unnamed = wayList(inv(tailscaleReady), caps, forAssistant).more.at(-1)!;
  assert.match(unnamed.line, /add the new address to your assistant\.$/);
});

test("in Settings the temporary address stays in the list with the short line", () => {
  const { featured } = wayList(inv(tailscaleReady), caps, { assistant: "Claude" });
  assert.equal(featured[0]!.providerId, "localhost-run");
  assert.equal(featured[0]!.line, "Free. No account. For a quick test only: the address can stop working within minutes.");
});

// R23 and R22a: facts a way states about itself. Absent means not known, and nothing is shown or reordered for it.
const madeUpNote = "Made-up note the way wrote about its port.";
const notReady = { prerequisites: [prerequisite("domain", "missing")] };
const projected = (...providers: ReturnType<typeof way>[]) =>
  projectCatalogFixture({ catalogRevision: "c1", observedAt: "x", schemaVersion: 1, providers });

test("a way whose address carries a port shows the way's own note, and only then", () => {
  const rowFor = (over: Record<string, unknown>) => wayRow(projected(way("cloudflare-named", over)).providers[0]!, caps);
  assert.equal(rowFor({ portInAddress: known(true), portNote: madeUpNote }).portNote, madeUpNote);
  assert.equal(rowFor({ portInAddress: known(false), portNote: null }).portNote, null, "no port");
  assert.equal(rowFor({ portInAddress: known(false), portNote: madeUpNote }).portNote, null, "no port, whatever the note");
  assert.equal(rowFor({ portInAddress: notKnown("decided-at-start"), portNote: madeUpNote }).portNote, null, "the port is chosen when the way starts");
  assert.equal(rowFor({ portInAddress: known(true), portNote: null }).portNote, null, "the way wrote no note: the app writes none");
  assert.equal(rowFor({ portInAddress: known(true), portNote: "   " }).portNote, null, "blank note");
  assert.equal(rowFor({}).portNote, null, "facts absent");
});

test("ready lasting ways are ordered by port, keeping equal ways ordered and unknown ports in place", () => {
  const [portA, unknownA, portB, noPortA, unknownB, noPortB] = [
    "localhost-run", "tailscale-funnel", "own-address", "cloudflare-named", "ngrok-https-edge", "tunnl-gg",
  ] as const;
  const providers = [
    way(portA, { ...stable, portInAddress: known(true) }),
    way(unknownA, { ...stable, prerequisites: tailscale("present"), portInAddress: notKnown("decided-at-start") }),
    way(portB, { ...stable, portInAddress: known(true) }),
    way(noPortA, { ...stable, portInAddress: known(false) }),
    way(unknownB, stable),
    way(noPortB, { ...stable, portInAddress: known(false) }),
  ];
  const catalog = projected(...providers);
  const order = (inventory: Inv, scope = {}) => allRows(inventory, scope).map((row) => row.providerId);
  assert.ok(allRows(catalog, forAssistant).every((row) => row.usable));
  assert.equal(recommendedWay(catalog, caps, {}, forAssistant)?.providerId, noPortA);
  assert.deepEqual(order(catalog, forAssistant), [noPortA, unknownA, noPortB, portA, unknownB, portB]);
  assert.deepEqual(order(catalog), providers.map((row) => row.providerId));
  const blocked = projected(...providers.slice(0, -1), way(noPortB, { ...stable, ...notReady, portInAddress: known(false) }));
  assert.deepEqual(order(blocked, forAssistant), [noPortA, unknownA, portA, portB, unknownB, noPortB]);
});

const trialId = "localhost-run";
const ownId = "own-address";
const otherId = "cloudflare-named";

// A way whose address stability the library does not state keeps the library's place, is offered to an
// assistant on the internet (unknown is not broken), and is never called temporary: the app guesses nothing.
for (const [row, declaration, providerId, ranksLast, offeredId, suggestedName] of [
  [1, stable, trialId, false, trialId, "the temporary address"],
  [2, stable, ownId, false, ownId, "your own address"],
  [3, { addressStability: known("ephemeral") }, trialId, true, undefined, null],
  [4, { addressStability: known("ephemeral") }, ownId, true, undefined, null],
  [5, { addressStability: notKnown("not-observed") }, trialId, false, trialId, null],
  [6, { addressStability: notKnown("not-observed") }, ownId, false, ownId, null],
  // Nothing stated in the row: the library fixture's own declaration for the way applies.
  [7, {}, trialId, true, undefined, null],
  [8, {}, ownId, false, ownId, "your own address"],
] as const) {
  test(`address stability row ${row} agrees across ranking, offer, suggestion and stopped copy`, () => {
    const inventory = projected(way(providerId, declaration), way(otherId, stable));
    const ranked = allRows(inventory, forAssistant).map((item) => item.providerId);
    assert.deepEqual(ranked, ranksLast ? [otherId, providerId] : [providerId, otherId]);
    const offered = recommendedWay(inventory, caps, { [otherId]: { text: "Setup needed." } }, forAssistant);
    assert.equal(offered?.providerId, offeredId);
    const suggestion = lastingWayToSetUp(inventory, caps, { blocks: { [providerId]: { text: "Setup needed." } } });
    assert.equal(
      stableAddressNeeded("Example Assistant", suggestion),
      suggestedName ? `Example Assistant needs an address that stays the same. One way to get one: ${suggestedName}.` : "Example Assistant needs an address that stays the same."
    );
    const route = projectRouteFixture(undefined, providerId);
    assert.equal(
      stoppedSentence({ ...route, addressStability: inventory.providers[0]!.addressStability }),
      ranksLast ? TEMPORARY_STOPPED_SENTENCE : STOPPED_SENTENCE
    );
  });
}

test("the way the assistant step names gets \", with a free account\" only when its data says it needs an account and the account is free", () => {
  const sentence = (account: Record<string, unknown>) =>
    stableAddressNeeded("Made-up Assistant", lastingWayToSetUp(projected(way("localhost-run"), way("cloudflare-named", { ...stable, ...notReady, ...account })), caps));
  const plain = "Made-up Assistant needs an address that stays the same. One way to get one: Cloudflare.";
  assert.equal(sentence({ needsAccount: known(true), accountFree: known(true) }), "Made-up Assistant needs an address that stays the same. One way to get one: Cloudflare, with a free account.");
  assert.equal(sentence({ needsAccount: known(true), accountFree: known(false) }), plain, "a paid account");
  assert.equal(sentence({ needsAccount: known(true) }), plain, "free or not is absent");
  assert.equal(sentence({ needsAccount: known(true), accountFree: notKnown("not-declared") }), plain);
  assert.equal(sentence({ needsAccount: known(false), accountFree: notKnown("no-account") }), plain, "no account needed");
  assert.equal(sentence({ accountFree: known(true) }), plain, "needs an account is absent");
  assert.equal(sentence({}), plain, "facts absent");
});
