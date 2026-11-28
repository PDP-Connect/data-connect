// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A job: something the owner wants done, in their words, with a way to tell from `facts`
 * whether it got done. The walker never sees the check or the facts.
 */

import type { WorldFacts } from "../world/facts.ts"

/** `passed: null` is inconclusive: a fact the check needs could not be read, or its precondition did not hold. */
export type Outcome = { readonly passed: boolean | null; readonly why: string }

/** What the walker saw, for checks that need evidence the owner was shown something. */
export interface Seen {
  readonly screens: readonly string[]
  readonly urls: readonly string[]
}

export interface Job {
  readonly id: string
  /** The owner's sentence: plain words, no interface words. */
  readonly sentence: string
  /** What the person knows that the job needs (an account name, a key they hold). Never a page or control name. */
  readonly knows?: string
  /**
   * Text the person would type, by what it is (from the sentence or `knows`). The choice walker can
   * type only these; it never invents text.
   */
  readonly values?: Readonly<Record<string, string>>
  /** For a question, the answers a choice walker picks from when it finishes (e.g. Yes, No). */
  readonly answers?: readonly string[]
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
  readonly outcome: (before: WorldFacts, after: WorldFacts, answer: string, seen: Seen) => Outcome
  /** Names of controls a right first press can have (a substring of the visible name). */
  readonly validFirstSteps: readonly string[]
  /** The shortest path, control names pressed in order; verified with the hands only when `pathVerified`. */
  readonly shortestPath: readonly string[]
  readonly pathVerified?: boolean
  /** Outside dependencies the job uses (dial names), for its fault worlds. */
  readonly uses: readonly string[]
  /** Set when no world can do the job yet: which stand-in or step is missing. */
  readonly blocked?: string
  /** What the feature file said that is not true, or other notes. */
  readonly note?: string
}

export const listOf = <T>(value: unknown): readonly T[] => (Array.isArray(value) ? (value as T[]) : [])
