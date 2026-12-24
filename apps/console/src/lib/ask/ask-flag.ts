// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readEarlyFeatures } from "../../app/(console)/lib/ref-client.ts";

export async function isAskEnabled(read = readEarlyFeatures): Promise<boolean> {
  return (await read())?.chat === true;
}

/** The mounted API uses the same persisted setting as the page and navigation. */
export function whenAskEnabled<Args extends unknown[]>(
  handler: (...args: Args) => Response | Promise<Response>,
  read = readEarlyFeatures,
): (...args: Args) => Promise<Response> {
  return async (...args) =>
    (await isAskEnabled(read)) ? handler(...args) : new Response(null, { status: 404 });
}
