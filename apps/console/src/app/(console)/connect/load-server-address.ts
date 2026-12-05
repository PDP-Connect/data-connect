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

export async function loadServerAddress(): Promise<ServerAddress> {
  // Not the deployment report: that is an admin's page, and a member must not be told to check an address.
  const answer = await getServerAddress().catch(unread);
  const address = classifyServerAddress(answer);
  return answer?.you_run_this_server === false ? { ...address, member: true } : address;
}
