// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector package carries the source's declaration, so downloading one follows Core's declaration retrieval
 * rules. These drive the installer's own download over real TLS against a loopback registry; the test's network
 * policy allows 127.0.0.1 in place of public addresses.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { installPinnedArtifact, isRegistryUnreachable, type PackageSource } from "../server/connector-install/index.ts";
import { createRegistryFetch, environmentProxy, type RegistryFetchOptions } from "../server/connector-install/registry-fetch.ts";
import { codeToStatus } from "../server/routes/ref-error-status.ts";
import { closeHttpServer } from "./helpers/close-test-server.ts";
import { LOOPBACK, startTlsOciRegistry, type TlsOciRegistry } from "./helpers/tls-oci-registry.ts";

const directory = mkdtempSync(join(tmpdir(), "registry-fetch-"));
let registry: TlsOciRegistry;
/** Every name lookup, in order, with the address answered. */
let lookups: string[] = [];
let answers: Record<string, string[]> = {};
let installs = 0;

before(async () => {
  registry = await startTlsOciRegistry(directory);
});
after(async () => {
  await registry.close();
  rmSync(directory, { force: true, recursive: true });
});
beforeEach(async () => {
  lookups = [];
  answers = {};
  await registry.dropConnections();
  registry.requests.length = 0;
  registry.redirectBlobsTo(null);
  registry.answerManifestsWith(null);
});

function guarded(options: RegistryFetchOptions = {}): typeof fetch {
  return createRegistryFetch({
    isAllowedAddress: (address) => address === LOOPBACK,
    proxyFor: () => null,
    resolveDns: (hostname) => {
      const queued = answers[hostname];
      const address = queued && queued.length > 1 ? (queued.shift() as string) : (queued?.[0] ?? LOOPBACK);
      lookups.push(`${hostname}=${address}`);
      return Promise.resolve([{ address }]);
    },
    tls: { ca: registry.ca },
    ...options,
  });
}

async function install(fetchImpl: typeof fetch, publish: Parameters<TlsOciRegistry["publish"]>[0] = {}) {
  const artifact = await registry.publish(publish);
  installs += 1;
  const root = join(directory, `install-${installs}`);
  const result = await installPinnedArtifact(root, artifact.entry, AbortSignal.timeout(20_000), registry.source(fetchImpl));
  return { artifact, result, root };
}

/** The test registry with the installer core's own retries, as an install from the published registry has them. */
function withProductionRetries(fetchImpl: typeof fetch): PackageSource {
  const source = registry.source(fetchImpl);
  return { ...source, coreOptions: { ...source.coreOptions, retryOptions: undefined } };
}

async function assertNotInstalled(source: PackageSource, publish: Parameters<TlsOciRegistry["publish"]>[0], code: string, message: RegExp) {
  const artifact = await registry.publish(publish);
  installs += 1;
  const root = join(directory, `install-${installs}`);
  const started = Date.now();
  await assert.rejects(installPinnedArtifact(root, artifact.entry, AbortSignal.timeout(20_000), source), (error: Error & { code?: string }) => {
    assert.match(error.message, message);
    assert.equal(error.code, code);
    return true;
  });
  // No wait between attempts: a refusal is not retried.
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  assert.equal(existsSync(root), false);
}

const storeRequests = () => registry.requests.filter((request) => request.path.startsWith("/store/"));

test("a download that the registry redirects, as ghcr does, installs the signed declaration", async () => {
  const opened = registry.connections();
  const { artifact, result, root } = await install(guarded());

  assert.equal(result.sourceDeclarationSha256, artifact.declarationDigest);
  assert.deepEqual(readFileSync(join(root, "source-declaration.json")), artifact.declarationBytes);
  assert.ok(storeRequests().length > 0, "blobs came from the redirect target");
  for (const request of storeRequests()) {
    assert.equal(request.host, `cdn.test:${registry.port}`);
    assert.equal(request.authorization, undefined, "the registry's token did not follow the redirect");
    assert.equal(request.cookie, undefined);
  }
  // One lookup and check for each connection, the redirect target's included, and connections are reused.
  assert.equal(lookups.length, registry.connections() - opened);
  assert.ok(lookups.length < registry.requests.length);
  assert.ok(lookups.includes(`cdn.test=${LOOPBACK}`));
});

test("only HTTPS addresses without a user name are asked", async () => {
  const fetchImpl = guarded();
  await assert.rejects(fetchImpl(`http://${registry.authority}/v2/x/manifests/latest`), /not an HTTPS address/);
  await assert.rejects(fetchImpl(`https://someone:secret@${registry.authority}/v2/x/manifests/latest`), /credentials/);
  assert.deepEqual(registry.requests, []);
  assert.deepEqual(lookups, []);
});

test("a redirect that carries a user name ends the install", async () => {
  registry.redirectBlobsTo((digest) => `https://someone:secret@cdn.test:${registry.port}/store/${digest}`);

  await assert.rejects(install(guarded()), /carries a user name or password/);
  assert.deepEqual(storeRequests(), []);
});

async function plainHttpListener(): Promise<{ hits: () => number; origin: string; server: Server }> {
  let hits = 0;
  const server = createHttpServer((_request, response) => {
    hits += 1;
    response.end("plain");
  });
  await new Promise<void>((done) => server.listen(0, LOOPBACK, done));
  return { hits: () => hits, origin: `http://cdn.test:${(server.address() as AddressInfo).port}`, server };
}

test("a redirect to plain HTTP ends the install and nothing is asked there", async () => {
  const plain = await plainHttpListener();
  registry.redirectBlobsTo((digest) => `${plain.origin}/store/${digest}`);
  try {
    await assert.rejects(install(guarded()), /Connector download refused: http:\/\/cdn\.test:\d+ is not an HTTPS address/);
    assert.equal(plain.hits(), 0);
  } finally {
    plain.server.close();
  }
});

test("a redirect to a host outside the network policy is checked and never connected to", async () => {
  registry.redirectBlobsTo((digest) => `https://internal.test:${registry.port}/store/${digest}`);
  answers["internal.test"] = ["10.0.0.7"];

  await assert.rejects(install(guarded()), (error: Error & { code?: string }) => {
    // The person is told what was refused, not that they are offline.
    assert.equal(error.message, "Connector download refused: internal.test resolves to 10.0.0.7, which is not a public address.");
    assert.equal(isRegistryUnreachable(error), false);
    assert.equal(codeToStatus[String(error.code)], 502);
    // Sent astray, which is not the same as the person's network pointing the registry somewhere private.
    assert.equal(error.code, "connector_download_refused");
    return true;
  });
  assert.ok(lookups.includes("internal.test=10.0.0.7"), "the redirect target had its own check");
  assert.deepEqual(storeRequests(), []);
});

test("the published policy refuses loopback and private addresses, by name and by literal", async () => {
  for (const address of [LOOPBACK, "10.1.2.3", "169.254.169.254", "::1", "fd00::1"]) {
    const fetchImpl = createRegistryFetch({ proxyFor: () => null, resolveDns: () => Promise.resolve([{ address }]) });
    await assert.rejects(fetchImpl("https://ghcr.example/v2/"), /is not a public address/, address);
  }
  await assert.rejects(createRegistryFetch({ proxyFor: () => null })("https://[::1]/v2/"), /is not a public address/);
});

test("an address accepted for one connection does not cover the next one", async () => {
  answers["registry.test"] = [LOOPBACK, "192.168.1.1"];
  const fetchImpl = guarded();
  const url = `https://${registry.authority}/token`;
  await (await fetchImpl(url)).text();
  await registry.dropConnections();

  await assert.rejects(fetchImpl(url), /registry\.test resolves to 192\.168\.1\.1/);
  assert.equal(registry.requests.length, 1, "only the connection made on the accepted answer arrived");
});

test("a redirect is followed only for content that a digest fixes, and only five times", async () => {
  const blobUrl = `https://${registry.authority}/v2/x/y/blobs/sha256:${"a".repeat(64)}`;
  const headers = { authorization: "Bearer anonymous-pull" };
  registry.redirectBlobsTo((digest) => `https://${registry.authority}/v2/x/y/blobs/${digest}`);
  await assert.rejects(guarded()(blobUrl, { headers }), /redirected more than 5 times/);
  assert.equal(registry.requests.length, 6);

  registry.requests.length = 0;
  await assert.rejects(guarded()(`https://${registry.authority}/v2/x/y/blobs/latest`, { headers }), /no digest fixes/);
  assert.equal(registry.requests.length, 1);

  const manual = await guarded()(blobUrl, { headers, redirect: "manual" });
  assert.equal(manual.status, 307, "a caller that follows redirects itself gets the answer");
});

test("a declaration that needs a remote schema is refused and the schema is not fetched", async () => {
  const fieldSchema = { $ref: "https://schemas.example/remote.json" };

  await assert.rejects(install(guarded(), { fieldSchema }), /source\.declaration\.nonlocal_schema_reference/);
  assert.ok(lookups.every((lookup) => !lookup.startsWith("schemas.example")));
});

test("a configured forward proxy is asked for the checked address, not the host name", async () => {
  const asked: string[] = [];
  const sockets = new Set<Socket>();
  const proxy = createHttpServer();
  proxy.on("connect", (request, socket, head) => {
    asked.push(String(request.url));
    const [host, port] = String(request.url).split(":") as [string, string];
    const upstream = connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    for (const end of [upstream, socket as Socket]) {
      sockets.add(end);
      end.on("error", () => end.destroy());
    }
  });
  await new Promise<void>((done) => proxy.listen(0, LOOPBACK, done));
  const proxyUrl = new URL(`http://${LOOPBACK}:${(proxy.address() as AddressInfo).port}`);
  try {
    const { root } = await install(guarded({ proxyFor: () => proxyUrl }));
    assert.ok(existsSync(join(root, "source-declaration.json")));
    assert.ok(asked.length > 0);
    assert.deepEqual([...new Set(asked)], [`${LOOPBACK}:${registry.port}`]);
    assert.equal(asked.length, lookups.length, "each tunnel followed its own check");
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await closeHttpServer(proxy);
  }
});

test("a proxy that needs a sign-in is refused rather than sent one", async () => {
  const fetchImpl = guarded({ proxyFor: () => new URL("http://name:secret@proxy.example:3128") });
  await assert.rejects(fetchImpl(`https://${registry.authority}/v2/x/manifests/latest`), /proxy needs a sign-in/);
  assert.deepEqual(registry.requests, []);
});

test("the proxy is used only when Node was told to use one, and not for exempt hosts", () => {
  const url = new URL("https://ghcr.io/v2/");
  const proxy = { HTTPS_PROXY: "http://proxy.example:3128" };
  assert.equal(environmentProxy(url, proxy, []), null);
  assert.equal(environmentProxy(url, { ...proxy, NODE_USE_ENV_PROXY: "1" }, [])?.host, "proxy.example:3128");
  assert.equal(environmentProxy(url, proxy, ["--use-env-proxy"])?.host, "proxy.example:3128");
  for (const NO_PROXY of ["*", "ghcr.io", "example.org,.ghcr.io"]) {
    assert.equal(environmentProxy(url, { ...proxy, NODE_USE_ENV_PROXY: "1", NO_PROXY }, []), null, NO_PROXY);
  }
});

test("a refusal ends the install, although a later answer for the same name would be accepted", async () => {
  answers["registry.test"] = ["10.0.0.7", LOOPBACK];

  await assertNotInstalled(
    withProductionRetries(guarded()), {}, "connector_download_address_refused", /registry\.test resolves to 10\.0\.0\.7/
  );
  assert.deepEqual(lookups, ["registry.test=10.0.0.7"], "one attempt");
  assert.deepEqual(registry.requests, []);
});

test("a refused signature candidate refuses the install although another signature verifies", async () => {
  const artifact = await registry.publish({ secondSignature: true });
  registry.redirectBlobsTo((digest) =>
    digest === artifact.firstSignatureDigest
      ? `https://internal.test:${registry.port}/store/${digest}`
      : `${registry.cdnOrigin}/store/${digest}`
  );
  answers["internal.test"] = ["10.0.0.7"];

  await assertNotInstalled(
    withProductionRetries(guarded()), { secondSignature: true }, "connector_download_refused", /internal\.test resolves to 10\.0\.0\.7/
  );
  assert.ok(lookups.includes("internal.test=10.0.0.7"));
});

test("a registry that writes the refusal's words in its own error is an ordinary failure", async () => {
  registry.answerManifestsWith("Connector download refused: the registry says so.;");

  await assert.rejects(install(guarded()), (error: Error & { code?: string }) => {
    assert.match(error.message, /the registry says so/);
    assert.notEqual(error.name, "ConnectorDownloadRefused");
    assert.equal(error.code?.startsWith("connector_download"), undefined);
    return true;
  });
});

/** A forward proxy, HTTPS unless `secure` is false; `onConnect` decides what a CONNECT request gets. */
async function proxyWith(onConnect: (socket: Socket) => void, { secure = true } = {}) {
  const names: (string | false | undefined)[] = [];
  const sockets = new Set<Socket>();
  const proxy = secure ? createHttpsServer(registry.certificate) : createHttpServer();
  proxy.on("secureConnection", (socket) => names.push((socket as unknown as { servername?: string | false }).servername));
  proxy.on("connect", (_request, socket) => {
    sockets.add(socket as Socket);
    socket.on("error", () => undefined);
    onConnect(socket as Socket);
  });
  await new Promise<void>((done) => proxy.listen(0, "localhost", done));
  return {
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await closeHttpServer(proxy);
    },
    names,
    url: new URL(`${secure ? "https" : "http"}://localhost:${(proxy.address() as AddressInfo).port}`),
  };
}

const manifestUrl = () => `https://${registry.authority}/v2/x/manifests/latest`;

test("an HTTPS proxy is asked for by its own name, and its 407 says it needs a sign-in", async () => {
  const proxy = await proxyWith((socket) => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"));
  try {
    await assert.rejects(guarded({ proxyFor: () => proxy.url })(manifestUrl()), (error: Error & { code?: string }) => {
      assert.equal(error.code, "connector_download_proxy_sign_in");
      assert.equal(isRegistryUnreachable(error), false);
      return true;
    });
    assert.deepEqual(proxy.names, ["localhost"]);
  } finally {
    await proxy.close();
  }
});

test("a proxy that opens a tunnel and then says nothing is given up on", async () => {
  const proxy = await proxyWith((socket) => socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"), {
    secure: false,
  });
  try {
    const started = Date.now();
    await assert.rejects(
      guarded({ proxyFor: () => proxy.url, proxyWaitMs: 300 })(manifestUrl(), { signal: AbortSignal.timeout(4000) }),
      (error: Error) => /did not complete/.test(String((error.cause as Error | undefined)?.message))
    );
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  } finally {
    await proxy.close();
  }
});

test("abandoning a download closes the tunnel it was opening", { timeout: 5_000 }, async (t) => {
  let closed: (() => void) | undefined;
  const tunnelClosed = new Promise<void>((done) => {
    closed = done;
  });
  const controller = new AbortController();
  let tunnels = 0;
  const proxy = await proxyWith((socket) => {
    tunnels += 1;
    // A plain proxy socket hears the other side hang up as "end".
    socket.once("end", () => closed?.());
    socket.once("close", () => closed?.());
    // The first bytes through the tunnel are the TLS greeting: abandon the download mid-handshake.
    socket.once("data", () => controller.abort());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  }, { secure: false });
  t.after(() => proxy.close());
  const twoAddresses = guarded({
    isAllowedAddress: () => true,
    proxyFor: () => proxy.url,
    resolveDns: () => Promise.resolve([{ address: LOOPBACK }, { address: "127.0.0.2" }]),
  });
  await assert.rejects(twoAddresses(manifestUrl(), { signal: controller.signal }));
  await tunnelClosed;
  await delay(40);
  assert.equal(tunnels, 1, "the second address is not tried for an abandoned download");
});
