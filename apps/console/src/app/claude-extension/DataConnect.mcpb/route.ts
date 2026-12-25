// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { claudeDesktopOffer, claudeExtension, openedOnThisComputer } from "../../../lib/claude-extension.ts";
import { getProductIdentity } from "../../(console)/lib/product-identity.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The file for Claude's desktop app. The desktop window saves and opens it (src-tauri/src/unified.rs); a browser saves it. */
export async function GET(request: Request): Promise<Response> {
  const here = openedOnThisComputer(request.headers) ? await claudeDesktopOffer() : null;
  if (!here) return new Response("Not found", { headers: { "cache-control": "no-store" }, status: 404 });
  const file = await claudeExtension(here, getProductIdentity().version);
  return new Response(new Uint8Array(file), {
    headers: {
      "cache-control": "no-store",
      "content-disposition": 'attachment; filename="DataConnect.mcpb"',
      "content-type": "application/octet-stream",
    },
  });
}
