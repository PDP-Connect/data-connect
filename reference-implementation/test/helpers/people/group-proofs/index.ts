// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readdirSync } from "node:fs";
import type { ActorRequest, ActorResponse } from "../actors.ts";
import type { PeopleWorld, Person, PersonId } from "../world.ts";

/**
 * What a group proof module sees after the sweep has sent A's three requests for one route.
 * `own` and `other` hold the seeded ids and markers the fixture holds for each person.
 */
export interface GroupProofContext {
  readonly key: string;
  readonly template: string;
  readonly method: string;
  readonly listener: "AS" | "RS";
  readonly world: PeopleWorld;
  readonly caller: Person;
  readonly callerId: PersonId;
  readonly other: Person;
  readonly otherId: PersonId;
  readonly ownIds: Readonly<Record<string, string>>;
  readonly otherIds: Readonly<Record<string, string>>;
  readonly ownNeedles: readonly string[];
  readonly otherNeedles: readonly string[];
  /** The caller's request for the caller's own object. */
  readonly mine: ActorResponse;
  /** The caller's request for the other person's object. */
  readonly foreign: ActorResponse;
  /** The caller's request for an unknown object, or null for a route with no selector. */
  readonly absent: ActorResponse | null;
  readonly foreignInit: ActorRequest;
}

/**
 * Returns what the response proved, in one sentence, or null when this module does not cover the route.
 * A proof must assert its claim (throw on failure); it never returns a string to mean "probably fine".
 */
export type GroupProof = (context: GroupProofContext) => Promise<string | null>;

/** Every module in `dir` (not `index.ts`, not a `_`-prefixed helper) default-exports one GroupProof. */
export async function loadGroupProofsFrom(dir: URL): Promise<readonly GroupProof[]> {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && name !== "index.ts" && !name.startsWith("_"))
    .sort();
  return Promise.all(files.map(async (name) => {
    const module = (await import(new URL(name, dir).href)) as { default?: GroupProof };
    if (typeof module.default !== "function") throw new Error(`${name}: default-export a GroupProof`);
    return module.default;
  }));
}

let loaded: Promise<readonly GroupProof[]> | undefined;

export async function proveGroupControl(context: GroupProofContext): Promise<string | null> {
  loaded ??= loadGroupProofsFrom(new URL("./", import.meta.url));
  for (const proof of await loaded) {
    // biome-ignore lint/performance/noAwaitInLoops: A proof can change state, so modules run one at a time and stop at the first that covers the route.
    const evidence = await proof(context);
    if (evidence) return evidence;
  }
  return null;
}
