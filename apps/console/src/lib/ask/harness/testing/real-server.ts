// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { handleStreamableHttpRequest } from "../../../../../../../reference-implementation/vendor/mcp-server/src/server.ts";
import type { McpFetch } from "../types.ts";

/**
 * The repository's real MCP server, run in this process behind a fetch-shaped
 * transport, so tests see its real tool descriptions and schemas. `rsFetch`
 * stands in for the record server the tools read from.
 */
export function realServerTransport(rsFetch: typeof fetch): McpFetch {
	return (url, init) =>
		handleStreamableHttpRequest(
			new Request(new URL(url, "https://console.test"), {
				body: init.body,
				headers: init.headers,
				method: init.method,
				signal: init.signal,
			}),
			{
				accessToken: "server-side-only-token",
				fetch: rsFetch,
				providerUrl: "https://provider.test",
			},
		);
}
