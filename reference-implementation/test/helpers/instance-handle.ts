// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { introspectionHeaders } from "./introspection.ts";

/**
 * The handle a token reads one instance by. Blob URLs name this handle, never the stored id, so a
 * test that builds a blob URL by hand reads it from the authorization server's introspection
 * response, the way the resource server learns it. Pass the stored id to pick one instance; without
 * it the token must be bound to exactly one. The server must run with `TEST_INTROSPECTION_SERVER_OPTS`.
 */
export async function instanceHandle(asUrl: string, token: string, storedInstanceId?: string): Promise<string> {
  const response = await fetch(`${asUrl}/introspect`, {
    body: new URLSearchParams({ token }).toString(),
    headers: introspectionHeaders("application/x-www-form-urlencoded"),
    method: "POST",
  });
  const info = (await response.json()) as {
    pdpp_instance_bindings?: Array<{ instance_id: string; rs_instance: string }>;
  };
  const handles = new Set(
    (info.pdpp_instance_bindings ?? [])
      .filter((binding) => !storedInstanceId || binding.rs_instance === storedInstanceId)
      .map((binding) => binding.instance_id)
  );
  const [handle] = handles;
  if (handles.size !== 1 || !handle) {
    throw new Error(`expected one handle${storedInstanceId ? ` for ${storedInstanceId}` : ""}, got ${handles.size}`);
  }
  return handle;
}
