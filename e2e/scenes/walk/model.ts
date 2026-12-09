// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One chat-completions call to an OpenAI-compatible endpoint, with tools.
 * SCENES_MODEL_BASE_URL (ending in /v1), SCENES_MODEL_KEY, SCENES_MODEL. The key is read
 * from the environment only and never printed or written.
 */

export interface ModelConfig {
  readonly baseUrl: string
  readonly key: string
  readonly model: string
}

export class ModelError extends Error {}

/** Text from the endpoint with the configured key removed (an auth error may echo it), bounded. */
export function redact(config: Pick<ModelConfig, "key">, text: string, limit = 300): string {
  const clean = config.key && config.key.length >= 4 ? text.split(config.key).join("[key]") : text
  return clean.slice(0, limit)
}

export function modelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const missing = ["SCENES_MODEL_BASE_URL", "SCENES_MODEL_KEY", "SCENES_MODEL"].filter(name => !env[name])
  if (missing.length) throw new ModelError(`Missing ${missing.join(", ")}`)
  return { baseUrl: env.SCENES_MODEL_BASE_URL!.replace(/\/$/, ""), key: env.SCENES_MODEL_KEY!, model: env.SCENES_MODEL! }
}

export type Message =
  | { role: "system" | "user"; content: string | readonly ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[] }
  | { role: "assistant"; content: string | null; tool_calls?: readonly ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string }

export interface ToolCall {
  readonly id: string
  readonly type: "function"
  readonly function: { readonly name: string; readonly arguments: string }
}

export interface Tool {
  readonly type: "function"
  readonly function: { readonly name: string; readonly description: string; readonly parameters: Record<string, unknown> }
}

export interface Reply {
  readonly message: { content: string | null; tool_calls?: readonly ToolCall[] }
  readonly usage: { prompt: number; completion: number }
  /** The model the endpoint says answered. */
  readonly answeredBy: string | null
  readonly ms: number
}

interface CompletionBody {
  readonly choices?: readonly { readonly message?: Partial<Reply["message"]> }[]
  readonly model?: string
  readonly usage?: { readonly completion_tokens?: number; readonly prompt_tokens?: number }
}

/** How long one model request may take (a shared local model can queue for minutes). */
const TIMEOUT_MS = Number(process.env.SCENES_MODEL_TIMEOUT_MS ?? 400_000)

/** One retry when the endpoint timed out or answered 5xx: a queued shared model, not the caller's error. */
async function retried<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt()
  } catch (error) {
    if (!(error instanceof ModelError && /did not answer|answered 5\d\d/.test(error.message))) throw error
    return attempt()
  }
}

export function chat(config: ModelConfig, messages: readonly Message[], tools: readonly Tool[], timeoutMs = TIMEOUT_MS): Promise<Reply> {
  return retried(() => chatOnce(config, messages, tools, timeoutMs))
}

async function chatOnce(config: ModelConfig, messages: readonly Message[], tools: readonly Tool[], timeoutMs: number): Promise<Reply> {
  const started = Date.now()
  let response: Response
  try {
    response = await fetch(`${config.baseUrl}/chat/completions`, {
      body: JSON.stringify({ max_tokens: 800, messages, model: config.model, temperature: 0.3, tool_choice: "required", tools }),
      headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new ModelError(`The model endpoint did not answer: ${redact(config, (error as Error).message)}`)
  }
  const text = await response.text()
  if (!response.ok) throw new ModelError(`The model endpoint answered ${response.status}: ${redact(config, text)}`)
  let body: CompletionBody
  try {
    body = JSON.parse(text)
  } catch {
    throw new ModelError(`The model endpoint did not answer JSON: ${redact(config, text, 200)}`)
  }
  const message = body.choices?.[0]?.message
  if (!message) throw new ModelError(`The model answered no message: ${redact(config, text, 200)}`)
  return {
    answeredBy: body.model ?? null,
    message: { content: message.content ?? null, tool_calls: message.tool_calls },
    ms: Date.now() - started,
    usage: { completion: body.usage?.completion_tokens ?? 0, prompt: body.usage?.prompt_tokens ?? 0 },
  }
}

/** One plain completion (no tools), for judges. Returns the text. */
export function complete(config: ModelConfig, messages: readonly Message[], timeoutMs = Math.max(TIMEOUT_MS, 600_000)): Promise<{ text: string; answeredBy: string | null; usage: Reply["usage"]; ms: number }> {
  return retried(() => completeOnce(config, messages, timeoutMs))
}

async function completeOnce(config: ModelConfig, messages: readonly Message[], timeoutMs: number): Promise<{ text: string; answeredBy: string | null; usage: Reply["usage"]; ms: number }> {
  const started = Date.now()
  let response: Response
  try {
    response = await fetch(`${config.baseUrl}/chat/completions`, {
      body: JSON.stringify({ max_tokens: 4000, messages, model: config.model, temperature: 0.2 }),
      headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new ModelError(`The model endpoint did not answer: ${redact(config, (error as Error).message)}`)
  }
  const text = await response.text()
  if (!response.ok) throw new ModelError(`The model endpoint answered ${response.status}: ${redact(config, text)}`)
  let body: CompletionBody
  try {
    body = JSON.parse(text)
  } catch {
    throw new ModelError(`The model endpoint did not answer JSON: ${redact(config, text, 200)}`)
  }
  return {
    answeredBy: body.model ?? null,
    ms: Date.now() - started,
    text: String(body.choices?.[0]?.message?.content ?? ""),
    usage: { completion: body.usage?.completion_tokens ?? 0, prompt: body.usage?.prompt_tokens ?? 0 },
  }
}
