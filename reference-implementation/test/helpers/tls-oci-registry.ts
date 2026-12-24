// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector registry on loopback that behaves as ghcr.io does where it matters to a download: TLS, an anonymous
 * pull token behind a 401 challenge, blobs answered with a 307 to a second host, and a signature stored beside the
 * artifact. Its signature is not real; a caller passes the installer core a verifier that accepts it.
 *
 * `registry.test` and `cdn.test` have no public DNS. `resolveDns` answers them, so a download that reaches this
 * server shows that the client connected to the address it was given and looked nothing up itself.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import type { ConnectorCatalogEntry, PackageSource } from "../../server/connector-install/index.ts";

export const LOOPBACK = "127.0.0.1";

export interface RequestSeen {
  /** The server address the client connected to. */
  readonly address: string;
  readonly authorization: string | undefined;
  readonly cookie: string | undefined;
  readonly host: string;
  readonly path: string;
}

export interface PublishedArtifact {
  readonly declarationBytes: Buffer;
  readonly declarationDigest: string;
  /** The digest of the signature bundle a client meets first. */
  readonly firstSignatureDigest: string;
  readonly entry: ConnectorCatalogEntry;
}

export interface TlsOciRegistry {
  readonly authority: string;
  /** Manifests are denied with these words in the registry's error body; null serves them again. */
  answerManifestsWith: (message: string | null) => void;
  readonly ca: Buffer;
  readonly certificate: { readonly cert: Buffer; readonly key: Buffer };
  readonly cdnOrigin: string;
  close: () => Promise<void>;
  /** TLS connections accepted so far. */
  connections: () => number;
  /** Close every open connection, so the next request needs a new one. */
  dropConnections: () => Promise<void>;
  readonly port: number;
  publish: (options?: {
    readonly connectorKey?: string;
    readonly fieldSchema?: unknown;
    readonly secondSignature?: boolean;
  }) => Promise<PublishedArtifact>;
  /** Where the next blob redirects point; the default is this server under `cdn.test`. */
  redirectBlobsTo: (location: ((digest: string) => string) | null) => void;
  readonly requests: RequestSeen[];
  /** The installer source that downloads from here through the given fetch. */
  source: (fetchImpl: typeof fetch) => PackageSource;
}

const sha = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

function tarGz(files: Readonly<Record<string, string>>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function certificates(directory: string): { ca: Buffer; cert: Buffer; key: Buffer } {
  mkdirSync(directory, { recursive: true });
  const file = (name: string) => join(directory, name);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  openssl(
    "req", "-x509", ...key, "-days", "2", "-subj", "/CN=Test registry CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign",
    "-keyout", file("ca.key"), "-out", file("ca.pem")
  );
  openssl("req", ...key, "-subj", "/CN=registry.test", "-keyout", file("server.key"), "-out", file("server.csr"));
  writeFileSync(
    file("server.ext"),
    "subjectAltName=DNS:registry.test,DNS:cdn.test,DNS:internal.test,DNS:localhost\nextendedKeyUsage=serverAuth\n"
  );
  openssl(
    "x509", "-req", "-days", "2", "-in", file("server.csr"), "-CA", file("ca.pem"), "-CAkey", file("ca.key"),
    "-CAcreateserial", "-extfile", file("server.ext"), "-out", file("server.pem")
  );
  return { ca: readFileSync(file("ca.pem")), cert: readFileSync(file("server.pem")), key: readFileSync(file("server.key")) };
}

export interface TlsOciRegistryOptions {
  /** End each connection after its answer, so every request a client makes needs a new one. */
  readonly closeEachConnection?: boolean;
  readonly onRequest?: (request: RequestSeen) => void;
}

export async function startTlsOciRegistry(
  directory: string,
  { closeEachConnection = false, onRequest }: TlsOciRegistryOptions = {}
): Promise<TlsOciRegistry> {
  const tls = certificates(join(directory, "tls"));
  const core = createRequire(import.meta.url).resolve("@opendatalabs/data-connectors-tools/installer-core");
  const declarations = (await import(pathToFileURL(join(dirname(core), "source-declaration.mjs")).href)) as {
    declarationVersion: (declaration: Record<string, unknown>) => string;
  };
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, Buffer>();
  const requests: RequestSeen[] = [];
  let redirect: ((digest: string) => string) | null = null;
  let manifestMessage: string | null = null;
  let authority = "";
  let cdnOrigin = "";

  const blob = (bytes: Buffer, mediaType: string) => {
    blobs.set(sha(bytes), bytes);
    return { digest: sha(bytes), mediaType, size: bytes.length };
  };
  const manifest = (value: unknown, ...tags: string[]): string => {
    const bytes = json(value);
    manifests.set(sha(bytes), bytes);
    for (const tag of tags) {
      manifests.set(tag, bytes);
    }
    return sha(bytes);
  };

  const answer = (request: IncomingMessage, response: ServerResponse) => {
    const host = String(request.headers.host);
    const path = new URL(request.url ?? "/", "https://registry.test").pathname;
    const seen: RequestSeen = {
      address: String(request.socket.localAddress),
      authorization: request.headers.authorization,
      cookie: request.headers.cookie,
      host,
      path,
    };
    requests.push(seen);
    onRequest?.(seen);
    if (closeEachConnection) {
      response.setHeader("connection", "close");
    }
    const send = (status: number, body: Buffer | string = "", headers: Record<string, string> = {}) =>
      response.writeHead(status, headers).end(body);
    if (path.startsWith("/store/")) {
      const bytes = blobs.get(decodeURIComponent(path.slice("/store/".length)));
      return bytes ? send(200, bytes) : send(404);
    }
    if (path === "/token") {
      return send(200, json({ token: "anonymous-pull" }));
    }
    if (request.headers.authorization !== "Bearer anonymous-pull") {
      return send(401, "", { "www-authenticate": `Bearer realm="https://${authority}/token",service="test"` });
    }
    const match = /^\/v2\/[^?]+\/(manifests|blobs)\/([^/]+)$/.exec(path);
    if (!match) {
      return send(404, json({ errors: [{ code: "NOT_FOUND" }] }));
    }
    const [, kind, reference] = match as unknown as [string, string, string];
    if (kind === "manifests" && manifestMessage !== null) {
      return send(403, json({ errors: [{ code: "DENIED", message: manifestMessage }] }));
    }
    if (kind === "manifests") {
      const bytes = manifests.get(reference);
      return bytes
        ? send(200, bytes, { "content-type": "application/vnd.oci.image.manifest.v1+json" })
        : send(404, json({ errors: [{ code: "MANIFEST_UNKNOWN" }] }));
    }
    const location = redirect ? redirect(reference) : `${cdnOrigin}/store/${reference}?signature=one-time`;
    return send(307, "", { location });
  };

  const server = createServer({ cert: tls.cert, key: tls.key }, answer);
  let connections = 0;
  server.on("secureConnection", () => {
    connections += 1;
  });
  await new Promise<void>((done) => server.listen(0, LOOPBACK, done));
  const { port } = server.address() as AddressInfo;
  authority = `registry.test:${port}`;
  cdnOrigin = `https://cdn.test:${port}`;

  return {
    answerManifestsWith(message) {
      manifestMessage = message;
    },
    authority,
    ca: tls.ca,
    certificate: { cert: tls.cert, key: tls.key },
    cdnOrigin,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
    connections: () => connections,
    async dropConnections() {
      server.closeAllConnections();
      // Long enough for the client to see the close before it sends again.
      await new Promise<void>((done) => setTimeout(done, 50));
    },
    port,
    publish({ connectorKey = "registry-fixture", fieldSchema = { type: "string" }, secondSignature = false } = {}) {
      const version = "1.0.0";
      const source = { id: `https://registry.pdpp.dev/sources/${connectorKey}`, display: { name: "Registry fixture" } };
      const stream = {
        name: "items",
        primary_key: ["id"],
        schema: { type: "object", properties: { id: fieldSchema }, required: ["id"] },
        selection: { fields: true, resources: true },
        semantics: "append_only",
      };
      const profile = {
        connector_id: connectorKey,
        connector_key: connectorKey,
        protocol_version: "0.1.0",
        source,
        streams: [stream],
        version,
      };
      const declaration: Record<string, unknown> = {
        declaration_version: "",
        display: source.display,
        protocol_version: "0.1.0",
        publisher: { id: "https://github.com/PDP-Connect" },
        source: { kind: "connector", id: source.id },
        streams: [stream],
      };
      declaration.declaration_version = declarations.declarationVersion(declaration);
      const profileBytes = json(profile);
      const declarationBytes = json(declaration);
      const prefix = "application/vnd.pdpp.connector";
      const config = blob(
        json({
          connector_id: connectorKey,
          connector_key: connectorKey,
          entrypoint: "code/collection-profile.mjs",
          profile_digest: sha(profileBytes),
          protocol_version: "0.1.0",
          source_declaration_digest: sha(declarationBytes),
          version,
        }),
        `${prefix}.config.v1+json`
      );
      const digest = manifest({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config,
        layers: [
          blob(profileBytes, `${prefix}.profile.v1+json`),
          blob(tarGz({ "collection-profile.mjs": "export default {};\n" }), `${prefix}.code.v1.tar+gzip`),
          blob(declarationBytes, `${prefix}.source-declaration.v1+json`),
          blob(json({ builder: "test" }), `${prefix}.provenance.v1+json`),
          blob(tarGz({ LICENSE: "test\n" }), `${prefix}.licenses.v1.tar+gzip`),
        ],
      });
      const bundleType = "application/vnd.dev.sigstore.bundle.v0.3+json";
      const statement = json({ subject: [{ digest: { sha256: digest.slice("sha256:".length) } }] });
      const bundleBytes = json({ dsseEnvelope: { payload: statement.toString("base64") } });
      // Signature candidates are tried in order, so a second one listed first is the one a client meets first.
      const signatureFor = (bytes: Buffer) => {
        const layer = blob(bytes, bundleType);
        const signature = json({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          artifactType: bundleType,
          layers: [layer],
          subject: { digest },
        });
        manifests.set(sha(signature), signature);
        const listed = { artifactType: bundleType, digest: sha(signature), mediaType: "application/vnd.oci.image.manifest.v1+json", size: signature.length };
        return { layer, listed };
      };
      const signed = signatureFor(bundleBytes);
      const first = secondSignature ? signatureFor(json({ dsseEnvelope: { payload: statement.toString("base64") }, other: true })) : null;
      manifests.set(
        digest.replace(":", "-"),
        json({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.index.v1+json",
          manifests: [...(first ? [first.listed] : []), signed.listed],
        })
      );
      return Promise.resolve({
        declarationBytes,
        declarationDigest: sha(declarationBytes),
        firstSignatureDigest: (first ?? signed).layer.digest,
        entry: {
          config_digest: config.digest,
          connector_id: connectorKey,
          connector_key: connectorKey,
          digest,
          version,
        },
      });
    },
    redirectBlobsTo(location) {
      redirect = location;
    },
    requests,
    source: (fetchImpl) => ({
      coreOptions: {
        allowedOciRegistries: new Set([authority]),
        retryOptions: { attempts: 1 },
        sigstoreVerifier: () => Promise.resolve(),
      },
      fetch: fetchImpl,
      registry: authority,
    }),
  };
}
