// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * TypeSafe System One (Jev), used as its makers document it (docs.typesafe.ai: concepts/how-to-build-
 * with-system-one, primitives/*, patterns/fan-out, patterns/companion-noul, confidence,
 * model-jaggedness): code owns the control flow and the state; each request carries one state and
 * many narrow, independent questions (Choice, Noul, Score), answered in parallel; code composes the
 * answers and routes low confidence elsewhere. The model writes no text.
 *
 * The model is pinned (`JEV_MODEL`): thresholds are tuned on one version, and every reply records
 * the version that answered. Images are off (a preview behind a header); no question here sends one.
 */

import { ModelError, redact } from "../walk/model.ts"

/** The pinned model. Change it only after re-running `scenes jev calibrate` on the new version. */
export const JEV_MODEL = "jev-1.14.0"

/** Price per input token (Jev 1.13/1.14: $0.042 per million input tokens; output is free). docs.typesafe.ai/models */
export const JEV_INPUT_USD_PER_TOKEN = 0.042 / 1_000_000

export interface JevConfig {
  readonly baseUrl: string
  readonly key: string
  readonly model: string
}

/** The key comes from the environment (TYPESAFE_API_KEY) and is never printed; `SCENES_JEV_MODEL` overrides the pin. */
export function jevConfig(env: NodeJS.ProcessEnv = process.env): JevConfig {
  if (!env.TYPESAFE_API_KEY) throw new ModelError("Missing TYPESAFE_API_KEY (the TypeSafe key, passed by environment variable)")
  return { baseUrl: (env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai").replace(/\/$/, ""), key: env.TYPESAFE_API_KEY, model: env.SCENES_JEV_MODEL ?? JEV_MODEL }
}

export interface ChoiceAnswer {
  readonly type?: "choice"
  readonly choice: string
  readonly confidence: number
  readonly probabilities: Readonly<Record<string, number>>
}

export interface NoulAnswer {
  readonly type: "noul"
  readonly noul: number
}

export interface ScoreAnswer {
  readonly type: "score"
  readonly score: number
  readonly confidence: number
  readonly probabilities: Readonly<Record<string, number>>
}

export type Answer = ChoiceAnswer | NoulAnswer | ScoreAnswer

/** Criteria and instructions may be strings or structured objects (docs: "Use structure in the questions"). */
type Text = string | Readonly<Record<string, unknown>> | readonly unknown[]

export type Question =
  | { readonly type: "choice"; readonly instructions: Text; readonly criteria: Readonly<Record<string, Text>> }
  | { readonly type: "noul"; readonly instructions: Text; readonly criteria?: { readonly true: Text; readonly false: Text } }
  | { readonly type: "score"; readonly instructions: Text; readonly criteria: readonly Text[] }

export interface JevReply {
  readonly model: string
  readonly answers: Readonly<Record<string, Answer>>
  readonly usage: { readonly input_tokens: number; readonly output_tokens: number }
  readonly ms: number
}

/** What a request cost: tokens, dollars and seconds, for the run's accounting. */
export const costOf = (reply: Pick<JevReply, "usage" | "ms">) => ({ inputTokens: reply.usage.input_tokens, ms: reply.ms, usd: reply.usage.input_tokens * JEV_INPUT_USD_PER_TOKEN })

/** One System One request; retried after a pause on 429 or 5xx (twice), or when the network fails once. */
export async function systemOne(config: JevConfig, state: unknown, questions: Readonly<Record<string, Question>>, fetcher: typeof fetch = fetch): Promise<JevReply> {
  const started = Date.now()
  for (let attempt = 1; ; attempt++) {
    let response: Response
    try {
      response = await fetcher(`${config.baseUrl}/v1/systemone`, {
        body: JSON.stringify({ model: config.model, questions, state }),
        headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
        method: "POST",
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      if (attempt < 2) continue
      throw new ModelError(`TypeSafe did not answer: ${redact(config, (error as Error).message)}`)
    }
    const text = await response.text()
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      const after = Number(response.headers.get("retry-after"))
      await new Promise(done => setTimeout(done, Number.isFinite(after) && after > 0 ? after * 1000 : 2000 * attempt))
      continue
    }
    if (!response.ok) throw new ModelError(`TypeSafe answered ${response.status}: ${redact(config, text)}`)
    const body = JSON.parse(text)
    return { answers: body.answers, model: body.model, ms: Date.now() - started, usage: body.usage }
  }
}

/** A Choice's options in another order: Jev leans to the first option (model-jaggedness #8), so code asks in several orders. */
export function reorder<T>(entries: readonly T[], seed: number): T[] {
  const out = [...entries]
  let state = seed * 2654435761 + 1
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 1103515245 + 12345) % 2147483648
    const j = state % (i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}
