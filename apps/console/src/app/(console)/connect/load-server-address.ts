// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";
import { rethrowControlFlow } from "../lib/control-flow.ts";
import { getDeploymentDiagnostics } from "../lib/ref-client.ts";
import { classifyServerAddress, type ServerAddress } from "./server-address.ts";

function unread(error: unknown): null {
  rethrowControlFlow(error);
  return null;
}

export async function loadServerAddress(): Promise<ServerAddress> {
  const diagnostics = await getDeploymentDiagnostics().catch(unread);
  return classifyServerAddress(diagnostics);
}
