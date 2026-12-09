// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";
import { rethrowControlFlow } from "../lib/control-flow.ts";
import { getServerAddress } from "../lib/ref-client.ts";
import { classifyServerAddress, type ServerAddress } from "./server-address.ts";

function unread(error: unknown): null {
  rethrowControlFlow(error);
  return null;
}

/**
 * The server's address and who is asking. Owner setup advice is for a confirmed admin only, so a read that
 * failed, or an answer that does not say whether this person runs the server, is `unread`, never an admin.
 */
export async function loadServerAddress(): Promise<ServerAddress> {
  // Not the deployment report: that is an admin's page, and a member must not be told to check an address.
  const answer = await getServerAddress().catch(unread);
  const address = classifyServerAddress(answer);
  if (typeof answer?.you_run_this_server !== "boolean") {
    if (address.kind === "unknown" && address.sameWifiPaused !== undefined) return { kind: "unknown", unread: true };
    return { ...address, unread: true };
  }
  return answer.you_run_this_server ? address : { ...address, member: true };
}
