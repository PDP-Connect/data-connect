// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether Ask (the experimental chat over the person's own records) is mounted.
 *
 * Off unless the deployment sets `PDPP_ENABLE_CHAT=1`, like the other opt-in
 * surfaces (`PDPP_ENABLE_STREAM_PLAYGROUND`, `PDPP_ENABLE_DASHBOARD`). Read only
 * on the server: the page, the nav entry and `/api/chat/mcp` all ask here, so
 * with the flag off none of them exists.
 */
export function isAskEnabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env.PDPP_ENABLE_CHAT === "1";
}

/** Wraps a route handler so that, with Ask off, the endpoint is a plain 404 before any session or token work. */
export function whenAskEnabled<Args extends unknown[]>(
	handler: (...args: Args) => Response | Promise<Response>,
): (...args: Args) => Response | Promise<Response> {
	return (...args) =>
		isAskEnabled() ? handler(...args) : new Response(null, { status: 404 });
}
