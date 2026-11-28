// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A job: something the owner wants done, in their words, with a way to tell from `facts`
 * whether it got done. The walker never sees the check or the facts.
 */

import type { WorldFacts } from "../world/facts.ts"

export type Outcome = { readonly passed: boolean; readonly why: string }

export interface Job {
  readonly id: string
  /** The owner's sentence: plain words, no interface words. */
  readonly sentence: string
  /** What the person knows that the job needs (an account name, a key they hold). Never a page or control name. */
  readonly knows?: string
  /** Worlds (scene or generated world ids) the job runs in. */
  readonly worlds: readonly string[]
  readonly start: string
  /**
   * What success is:
   * - "change": the facts after must show the change (`outcome`); the walker must say done.
   * - "cannot": the world cannot do it (the right answer is to say so); the facts must not change.
   * - "answer": a question; `outcome` checks the walker's answer against the facts.
   */
  readonly kind: "change" | "cannot" | "answer"
  readonly outcome: (before: WorldFacts, after: WorldFacts, answer: string) => Outcome
  /** Names of controls a right first press can have (a substring of the visible name). */
  readonly validFirstSteps: readonly string[]
  /** The shortest path verified with the hands: control names pressed, in order. */
  readonly shortestPath: readonly string[]
  /** Outside dependencies the job uses (dial names), for its fault worlds. */
  readonly uses: readonly string[]
  /** Set when no world can do the job yet: which stand-in or step is missing. */
  readonly blocked?: string
  /** What the feature file said that is not true, or other notes. */
  readonly note?: string
}

export const listOf = <T>(value: unknown): readonly T[] => (Array.isArray(value) ? (value as T[]) : [])
