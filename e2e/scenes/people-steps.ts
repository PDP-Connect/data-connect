// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The people steps of a scene, run as the admin and the people they invite do: the first-invite
 * check, an invitation and its one-time link, a person accepting that link with a password, and
 * the admin pausing them. Each goes through the server's own owner routes (JSON, so no CSRF form
 * pair); no row is written directly.
 */

import type { APIRequestContext } from "playwright"
import type { SceneStep } from "./scene-types.ts"
import { SceneError, type Stack } from "./stack.ts"

type PeopleStep = Extract<SceneStep, { firstInvite: unknown } | { person: unknown } | { invitation: unknown }>

export const isPeopleStep = (step: SceneStep): step is PeopleStep => "firstInvite" in step || "person" in step || "invitation" in step

/** A synthetic password every invited scene person uses; it is long enough and not on the blocklist. */
const SCENE_PERSON_PASSWORD = "synthetic-household-password-2026"

/** The fields the scene steps read off the server's answers. */
interface AdminAnswer {
  invitingAllowed?: boolean
  link?: string
  ownership?: { summary?: string }
  people?: { id: string; signInName: string }[]
}

async function adminJson(request: APIRequestContext, method: "GET" | "POST", url: string, data?: unknown) {
  const response = await request.fetch(url, { data, headers: { Accept: "application/json" }, method })
  const text = await response.text()
  const body = ((): AdminAnswer => {
    try {
      return JSON.parse(text) as AdminAnswer
    } catch {
      return {}
    }
  })()
  return { body, ok: response.ok(), status: response.status(), text }
}

function must(result: { body: AdminAnswer; ok: boolean; status: number; text: string }, what: string, hint: string): AdminAnswer {
  if (!result.ok) throw new SceneError("scene", `${what} failed (${result.status}): ${result.text.slice(0, 400)}`, hint)
  return result.body
}

async function invite(request: APIRequestContext, stack: Stack, name: string): Promise<string> {
  const made = must(
    await adminJson(request, "POST", `${stack.asUrl}/owner/people/invites`, { name }),
    `Inviting ${name}`,
    "Run a firstInvite step first: the server refuses invitations until the check has passed"
  )
  return String(made.link)
}

export async function runPeopleStep(step: PeopleStep, request: APIRequestContext, stack: Stack): Promise<void> {
  if ("firstInvite" in step) {
    const outcome = must(
      await adminJson(request, "POST", `${stack.asUrl}/owner/people/first-invite`, { name: step.firstInvite.name, signInName: step.firstInvite.signInName }),
      "The first-invite check",
      "Pick a sign-in name of 2 to 32 letters, digits, dots, dashes or underscores"
    )
    if (!outcome.invitingAllowed)
      throw new SceneError("scene", `The first-invite check did not pass: ${outcome.ownership?.summary ?? "no summary"}`, "A scene before the check must leave nothing without an owner")
    return
  }
  if ("invitation" in step) {
    await invite(request, stack, step.invitation.name)
    return
  }
  const { name, signInName, paused } = step.person
  const link = new URL(await invite(request, stack, name))
  const token = new URLSearchParams(link.hash.slice(1)).get("token")
  if (!token) throw new SceneError("scene", "The invitation link has no token", "The invite route puts the token in the link fragment")
  // The person opens the link on their own device: no cookie from the admin's browser.
  const accepted = await fetch(`${stack.asUrl}/owner/invite/accept`, {
    body: JSON.stringify({ name, password: SCENE_PERSON_PASSWORD, signInName, token }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  })
  if (accepted.status !== 201)
    throw new SceneError("scene", `${name} accepting the invitation failed (${accepted.status}): ${(await accepted.text()).slice(0, 300)}`, "Check the sign-in name and that the invitation is live")
  if (!paused) return
  const roster = must(await adminJson(request, "GET", `${stack.asUrl}/owner/people?view=management`), "Reading People", "")
  const person = (roster.people ?? []).find(row => row.signInName === signInName)
  if (!person) throw new SceneError("scene", `${name} is not on the roster`, "The accepted invitation should have made a person")
  const response = await request.fetch(`${stack.asUrl}/owner/people/${encodeURIComponent(person.id)}/access`, { data: { action: "pause" }, headers: { Accept: "application/json" }, method: "POST" })
  if (response.status() !== 204) throw new SceneError("scene", `Pausing ${name} failed (${response.status()})`, "")
}
