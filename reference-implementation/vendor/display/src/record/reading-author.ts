// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type ActorClass = "self" | "service" | "other" | "step";
const ACTOR_CLASSES: readonly ActorClass[] = ["self", "service", "other", "step"];

/**
 * The declared lists turned into a value-to-class map. A list that is not an array is ignored, as is a
 * value that is not a non-empty string, and a value listed under two classes, so a malformed
 * declaration names nobody rather than the wrong person.
 */
export function declaredActorValues(declared: unknown): Record<string, ActorClass> | undefined {
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) {
    return undefined;
  }
  const classes = new Map<string, ActorClass | null>();
  for (const actorClass of ACTOR_CLASSES) {
    const list = (declared as Record<string, unknown>)[actorClass];
    for (const value of Array.isArray(list) ? list : []) {
      if (typeof value === "string" && value) {
        const existing = classes.get(value);
        classes.set(value, existing === undefined || existing === actorClass ? actorClass : null);
      }
    }
  }
  const known = [...classes].filter((entry): entry is [string, ActorClass] => entry[1] !== null);
  return known.length ? Object.fromEntries(known) : undefined;
}

/** The owner, the data source, or another actor whose declared value is shown as written. */
export type ReadingAuthor = { who: "self" } | { who: "service" } | { who: "other"; name: string };

/** Resolve a sender using only classes the data source declares. */
export function declaredReadingAuthor(actorValues: Record<string, ActorClass> | undefined, actor: string): ReadingAuthor | null {
  const actorClass = actorValues?.[actor];
  return actorClass === "other" ? { who: "other", name: actor }
    : actorClass === "self" || actorClass === "service" ? { who: actorClass } : null;
}

/** How an author is named to the reader: the owner "You", the service by the source's name, another as written. */
export function readingAuthorLabel(by: ReadingAuthor, sourceName: string): string {
  return by.who === "self" ? "You" : by.who === "service" ? sourceName : by.name;
}

/** An actor is a record key when that field links to one record. Null means the target is ambiguous. */
export function actorRelationTarget(
  relationships: readonly { cardinality?: unknown; foreign_key?: unknown; stream?: string }[] | undefined,
  actorField: string | undefined,
): string | null | undefined {
  if (!actorField) return undefined;
  const targets = new Set(relationships?.flatMap(relation =>
    relation.cardinality === "has_one" && relation.foreign_key === actorField && relation.stream ? [relation.stream] : [],
  ));
  return targets.size > 1 ? null : targets.values().next().value;
}
