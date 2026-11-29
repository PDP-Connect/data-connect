// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The resource-server client Ask's MCP tools run on: the signed-in owner's
 * bearer, read-only.
 *
 * With an owner bearer the server already fans `schema`, `streams` and
 * `search` in across every connection. Stream-level reads (records,
 * aggregate, one stream's detail) need one connection selector, which
 * `/mcp` gets from its grant package. Here the connection is resolved from
 * the owner's own schema: one connection hosts the stream, so use it; several
 * do, so answer with the same typed `ambiguous_connection` error `/mcp` gives
 * and let the caller pick. Nothing is widened to repair an error.
 *
 * Server-only: the bearer must never reach browser code.
 */
import type { RsClient } from "@pdpp/mcp-server";

type RsResult<Body = unknown> = Awaited<ReturnType<typeof RsClient.prototype.getJson<Body>>>;
type RequestOptions = NonNullable<Parameters<RsClient["getJson"]>[1]>;

const STREAM_READ_PATH = /^\/v1\/streams\/([^/]+)(?:\/(?:records|aggregate)(?:\/.*)?)?$/;

interface SchemaStream {
  granted_connections?: Array<{ connection_id?: string; display_name?: string }>;
  name?: string;
}

function readOnlyRefusal<Body>(method: string): RsResult<Body> {
  return {
    contentType: "application/json",
    error: { code: "read_only", message: `Chat reads records only; ${method} is not available.`, type: "read_only" },
    ok: false,
    requestId: null,
    status: 405,
  };
}

/**
 * Narrow an owner-bearer `RsClient` to what Ask may do: reads only, with the
 * stream's connection resolved from the owner's own schema when the caller
 * gave none. Delegates every real request to `client`, so the bearer stays
 * inside it.
 */
export function scopeToOwnerReads(client: RsClient): RsClient {
  const get = client.getJson.bind(client);
  const scoped = Object.create(client) as RsClient;

  scoped.getJson = async <Body = unknown>(path: string, options: RequestOptions = {}): Promise<RsResult<Body>> => {
    const stream = STREAM_READ_PATH.exec(path)?.[1];
    const query = options.query ?? {};
    if (!stream || query.connection_id || query.connector_id) {
      return get<Body>(path, options);
    }
    const name = decodeURIComponent(stream);
    const schema = await get("/v1/schema");
    if (!schema.ok) {
      return schema as RsResult<Body>;
    }
    const connectors = (schema.body as { connectors?: Array<{ streams?: SchemaStream[] }> }).connectors ?? [];
    const hosts = connectors
      .flatMap((connector) => connector.streams ?? [])
      .filter((entry) => entry.name === name)
      .flatMap((entry) => entry.granted_connections ?? [])
      .filter((connection) => typeof connection.connection_id === "string");
    const [only] = hosts;
    if (hosts.length === 1 && only?.connection_id) {
      return get<Body>(path, { ...options, query: { ...query, connection_id: only.connection_id } });
    }
    const none = hosts.length === 0;
    return {
      contentType: "application/json",
      error: {
        code: none ? "not_found" : "ambiguous_connection",
        message: none
          ? `No source has a stream named '${name}'. Call schema to see what is available.`
          : `Several sources have '${name}'. Retry with one connection_id.`,
        type: none ? "not_found" : "ambiguous_connection",
        ...(none ? {} : { available_connections: hosts, retry_with: "connection_id" }),
      },
      ok: false,
      requestId: null,
      status: none ? 404 : 409,
    };
  };

  // postJson, patchJson and deleteJson all go through sendJson.
  scoped.sendJson = <Body = unknown>(method: string): Promise<RsResult<Body>> =>
    Promise.resolve(readOnlyRefusal<Body>(method));

  return scoped;
}
