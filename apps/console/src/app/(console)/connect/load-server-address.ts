// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";
import { rethrowControlFlow } from "../lib/control-flow.ts";
import { getDeploymentDiagnostics } from "../lib/ref-client.ts";
import { dataHome } from "../sources/add/data-home.ts";
import { forwardReachability } from "../settings/reachability-forward.ts";
import { classifyServerAddress, type ServerAddress } from "./server-address.ts";

function unread(error: unknown): null {
  rethrowControlFlow(error);
  return null;
}

export async function loadServerAddress(): Promise<ServerAddress> {
  const [environment, remoteState] = await Promise.all([
    getDeploymentDiagnostics().then((report) => report.environment).catch(unread),
    forwardReachability("/state").then(({ result }) => result.ok ? result.data : null).catch(unread),
  ]);
  return classifyServerAddress(environment, remoteState, dataHome() === "desktop");
}
