// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { loadOtherSignIns } from "../../(console)/settings/other-sign-ins-data.ts";

export const dynamic = "force-dynamic";

/** Whether another browser or a command-line token is signed in, for the steps that ask the owner to choose a password. */
export async function GET(): Promise<Response> {
  return Response.json({ otherSignIns: await loadOtherSignIns() }, { headers: { "cache-control": "no-store" } });
}
