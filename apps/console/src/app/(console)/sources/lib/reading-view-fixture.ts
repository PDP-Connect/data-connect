// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import path from "node:path";

/** What the ChatGPT connector's manifest must declare for the reading view; the same lines go to the connector repo. */
export const CHATGPT_READING_DECLARATIONS = {
  actor: { x_pdpp_actor_values: { self: ["user"], service: ["assistant"], step: ["system", "tool"] } },
  path: { x_pdpp_role: "reading-path" },
} as const;

type Property = Record<string, unknown>;
export interface FixtureStream {
  name: string;
  schema?: { properties: Record<string, Property> };
  [key: string]: unknown;
}

/**
 * The pinned shipped ChatGPT manifest's streams, with the reading-view declarations applied or left out.
 * The pin itself is not edited: it records what shipped. `declare: false` is the manifest as it is today.
 */
export function chatgptStreams({ actorValues = true, readingPath = true }: { actorValues?: boolean; readingPath?: boolean } = {}): FixtureStream[] {
  const manifest = JSON.parse(
    readFileSync(path.resolve(process.cwd(), "../../reference-implementation/test/fixtures/shipped-manifests/connectors/chatgpt/manifest.json"), "utf8"),
  ) as { streams: FixtureStream[] };
  const properties = manifest.streams.find((stream) => stream.name === "messages")?.schema?.properties;
  if (!properties?.role || !properties.on_current_branch) {
    throw new Error("the pinned ChatGPT manifest no longer has the messages fields this fixture declares on");
  }
  delete properties.on_current_branch.x_pdpp_role;
  delete properties.role.x_pdpp_actor_values;
  if (readingPath) Object.assign(properties.on_current_branch, CHATGPT_READING_DECLARATIONS.path);
  if (actorValues) Object.assign(properties.role, CHATGPT_READING_DECLARATIONS.actor);
  return manifest.streams;
}
