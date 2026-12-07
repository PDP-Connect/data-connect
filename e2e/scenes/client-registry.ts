// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The app registrations a scene has made, by display name, for grant steps that set `sameClient`: a real app that
 * asks again keeps its client registration. A name can have been registered more than once (every ordinary grant
 * step registers a new client), so a `sameClient` step must find exactly one; none or several is a scene mistake
 * and fails, instead of registering another client or picking one.
 */

import { SceneError } from "./stack.ts"

export type ClientRegistry<Client> = Map<string, Client[]>

export function rememberClient<Client>(registry: ClientRegistry<Client>, name: string, client: Client): void {
  registry.set(name, [...(registry.get(name) ?? []), client])
}

export function registeredClient<Client>(registry: ClientRegistry<Client>, name: string): Client {
  const known = registry.get(name) ?? []
  if (known.length !== 1) {
    throw new SceneError(
      "scene",
      `sameClient for ${name}: ${known.length === 0 ? "no app of that name has been registered yet" : `${known.length} apps of that name were registered, so the client is ambiguous`}`,
      "Register the app with an ordinary grant step first, once, then reuse it"
    )
  }
  return known[0] as Client
}
