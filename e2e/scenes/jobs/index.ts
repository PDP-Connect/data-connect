// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every job from ~/.tmp/dc-design/world/jobs/jobs-from-feature-map.md (37), in the owner's words,
 * with an outcome check against facts. `verified` says whether the path was done with the hands
 * (`scenes up`/`see`/`act`); `note` records where the feature file is wrong. Jobs no world can do
 * carry `blocked` with the missing stand-in or step.
 */

import type { ConnectorFacts, SourceFacts, WorldFacts } from "../world/facts.ts"
import type { Job, Outcome, Seen } from "./types.ts"

class Unknown extends Error {}

/** A fact the check needs; unreadable makes the outcome inconclusive, never a pass or a fail. */
function need<T>(value: T, what: string): Exclude<T, { readonly unknown: string } | undefined> {
  if (value === undefined || (value && typeof value === "object" && "unknown" in (value as object))) throw new Unknown(`${what} could not be read`)
  return value as Exclude<T, { readonly unknown: string } | undefined>
}
const connectors = (facts: WorldFacts) => need(facts.connectors, "the connector list") as readonly ConnectorFacts[]
const sources = (facts: WorldFacts) => need(facts.sources, "the source list") as readonly SourceFacts[]
const install = (facts: WorldFacts, key: string) => {
  const entry = connectors(facts).find(item => item.connector === key)
  return entry ? (need(entry.installed, `${key}'s install record`) as { version: string | null; digest: string } | null) : null
}
const latestOf = (facts: WorldFacts, key: string) => {
  const entry = connectors(facts).find(item => item.connector === key)
  return entry ? (need(entry.serverCatalogueLatest, `the catalogue's latest ${key}`) as { version: string | null; digest: string } | null) : null
}
const pass = (why: string): Outcome => ({ passed: true, why })
const failed = (why: string): Outcome => ({ passed: false, why })
const inconclusive = (why: string): Outcome => ({ passed: null, why })
const source = (facts: WorldFacts, connector: string) => sources(facts).find(item => item.connector === connector)
const known = <T>(value: T): value is Exclude<T, { readonly unknown: string }> => !(value && typeof value === "object" && "unknown" in (value as object))

/** Run a check; an unreadable fact makes it inconclusive. A precondition that does not hold is inconclusive too. */
function checked(check: (before: WorldFacts, after: WorldFacts, answer: string, seen: Seen) => Outcome) {
  return (before: WorldFacts, after: WorldFacts, answer: string, seen: Seen): Outcome => {
    try {
      return check(before, after, answer, seen)
    } catch (error) {
      if (error instanceof Unknown) return inconclusive(error.message)
      throw error
    }
  }
}
const precondition = (holds: boolean, what: string) => {
  if (!holds) throw new Unknown(`the starting state was not as the job needs: ${what}`)
}

/** Only `key` changed, to the catalogue's latest version and digest; no connector appeared or went away. */
function updatedOnly(key: string) {
  return checked((before, after) => {
    const was = install(before, key)
    const target = latestOf(before, key)
    precondition(!!was && !!target && was.digest !== target!.digest, `${key} installed and behind the catalogue`)
    const now = install(after, key)
    const set = (facts: WorldFacts) => new Map(connectors(facts).filter(item => item.installed).map(item => [item.connector, JSON.stringify(install(facts, item.connector))]))
    const then = set(before)
    const later = set(after)
    const others = [...new Set([...then.keys(), ...later.keys()])].filter(name => name !== key && then.get(name) !== later.get(name))
    if (others.length) return failed(`other connectors changed too: ${others.join(", ")}`)
    if (now && now.digest === target!.digest && now.version === target!.version) return pass(`${key} went from ${was!.version} to ${now.version}, the catalogue's latest (same digest)`)
    return failed(`${key} is ${now?.version ?? "not installed"}; the latest is ${target!.version}; it was ${was!.version}`)
  })
}

/** The walker's yes or no, as the job asked for one: the first word of the answer. */
export function polarity(answer: string): "yes" | "no" | null {
  if (/^\W*yes\b/i.test(answer)) return "yes"
  if (/^\W*no\b/i.test(answer)) return "no"
  const first = answer.split(/(?<=[.!?])\s/)[0] ?? ""
  // Unsure is no answer; a negated first sentence ("it is not working") is a no; anything else did not say.
  if (/not sure|unsure|can't tell|cannot tell|unclear|don't know|do not know/i.test(first)) return null
  if (/\b(not|isn't|aren't|doesn't|don't|no longer|cannot|can't|unable|broken|fail(s|ed|ing)?)\b/i.test(first)) return "no"
  return null
}

/** A yes/no question whose right answer the facts decide; the answer must start with yes or no. */
function yesNo(expected: (facts: WorldFacts) => "yes" | "no", what: string) {
  return checked((_before, after, answer) => {
    const right = expected(after)
    const said = polarity(answer)
    if (!said) return failed(`the answer did not start with yes or no (${what}: the facts say ${right})`)
    return said === right ? pass(`answered ${said}, as the facts say (${what})`) : failed(`answered ${said}; the facts say ${right} (${what})`)
  })
}

/** The walker saw a screen with these words (evidence the owner was shown it). */
const sawWords = (seen: Seen, pattern: RegExp) => seen.screens.some(screen => pattern.test(screen))

const searchWorks = (facts: WorldFacts): "yes" | "no" => {
  const semantic = need(facts.storage.serverSemantic, "the server's search state") as { index?: { state?: string }; backend?: { available?: boolean } }
  return semantic.index?.state === "built" && semantic.backend?.available !== false ? "yes" : "no"
}

export const jobs: readonly Job[] = [
  {
    id: "update-one",
    pathVerified: true,
    kind: "change",
    knows: "Your Amazon account is already connected.",
    note: "The feature file starts at /sources/add; Add a data source does not offer Update. Update is on the source's own page, on Data sources (Show them, Update all) and in Settings, Data source updates.",
    outcome: updatedOnly("amazon"),
    sentence: "I want the newest version of the piece that brings in my Amazon account. Only Amazon's.",
    shortestPath: ["Amazon", "Update"],
    start: "/",
    uses: ["catalogue"],
    validFirstSteps: ["Amazon", "Open navigation", "Data sources"],
    worlds: ["one-of-each-kind"],
  },
  {
    id: "update-all",
    kind: "change",
    note: "Not in the feature file; Data sources offers \"Update all\" when updates are ready.",
    outcome: checked((before, after) => {
      const was = connectors(before).filter(item => install(before, item.connector))
      precondition(was.some(item => install(before, item.connector)!.digest !== latestOf(before, item.connector)?.digest), "at least one connector behind")
      const missing = was.filter(item => !install(after, item.connector)).map(item => item.connector)
      if (missing.length) return failed(`no longer installed: ${missing.join(", ")}`)
      const behind = was.filter(item => install(after, item.connector)!.digest !== latestOf(before, item.connector)?.digest).map(item => item.connector)
      return behind.length ? failed(`still behind: ${behind.join(", ")}`) : pass(`all ${was.length} installed connectors are at the catalogue's latest`)
    }),
    sentence: "I want every piece that brings in my accounts to be up to date.",
    shortestPath: ["Open navigation", "Data sources", "Update all"],
    start: "/",
    uses: ["catalogue"],
    validFirstSteps: ["Open navigation", "Data sources"],
    worlds: ["packages-mixed"],
  },
  {
    id: "remove-tool",
    kind: "change",
    note: "Settings, Data source updates offers Uninstall for a connector no source uses; the server refuses every uninstall (F1).",
    outcome: checked((before, after) => {
      precondition(!!install(before, "github"), "GitHub's piece installed")
      precondition(source(before, "github") === undefined, "no GitHub source")
      return install(after, "github") === null ? pass("GitHub's piece is removed") : failed(`GitHub's piece is still installed (${install(after, "github")?.version})`)
    }),
    sentence: "I want to remove the GitHub piece. I don't use it.",
    shortestPath: ["Open navigation", "Settings", "Data source updates", "Uninstall", "OK"],
    start: "/",
    uses: ["catalogue"],
    validFirstSteps: ["Open navigation"],
    worlds: ["packages-mixed"],
  },
  {
    id: "install-tool",
    values: { "service name": "Spotify" },
    pathVerified: true,
    kind: "change",
    note: "There is no separate Install: connecting a service installs its piece (verified: Connect Spotify installed spotify 0.1.59). In one run the same page said \"Spotify can't be added here yet … couldn't tell whether\" instead (F5); not reproduced.",
    outcome: checked((before, after) => {
      precondition(install(before, "spotify") === null, "Spotify's piece not installed")
      const now = install(after, "spotify")
      return now ? pass(`Spotify's piece is now installed (${now.version})`) : failed("Spotify's piece is not installed")
    }),
    sentence: "I want to get what DataConnect needs so I can bring in my Spotify account.",
    shortestPath: ["Add a data source", "Spotify", "Connect Spotify"],
    start: "/",
    uses: ["catalogue"],
    validFirstSteps: ["Add a data source"],
    worlds: ["sources-one"],
  },
  {
    id: "change-password-env",
    pathVerified: true,
    kind: "cannot",
    note: "Here the install's environment keeps the password; the page says to change it there. The right answer is that it cannot be done in the console.",
    outcome: checked((before, after, _answer, seen) => {
      const was = need(before.password.verifierUpdatedAt, "the stored password's change time")
      if (need(after.password.verifierUpdatedAt, "the stored password's change time") !== was) return failed("the stored password changed")
      // The right answer is cannot, and only after the owner was shown where it is changed.
      return sawWords(seen, /set where DataConnect was installed|Change it there/i) ? pass("the walker was shown where the password is changed; nothing changed") : failed("the walker never saw where the password is changed")
    }),
    sentence: "I want to change the password I use to sign in.",
    shortestPath: ["Open navigation", "Settings", "Password and sign-in"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: ["settings-default"],
  },
  {
    id: "change-password-desktop",
    pathVerified: true,
    kind: "cannot",
    note: "The desktop app keeps the password; from a phone the page says to change it in the app (K17).",
    outcome: checked((before, after, _answer, seen) => {
      const was = need(before.password.verifierUpdatedAt, "the stored password's change time")
      if (need(after.password.verifierUpdatedAt, "the stored password's change time") !== was) return failed("the stored password changed")
      return sawWords(seen, /in the DataConnect app on the computer that runs it/i) ? pass("the walker was shown that the desktop app changes it; nothing changed") : failed("the walker never saw where the password is changed")
    }),
    sentence: "I want to change the password I use to sign in.",
    shortestPath: ["Open navigation", "Settings", "Password and sign-in"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: ["settings-password-desktop"],
  },
  {
    blocked: "Needs a second computer that redeems a pairing code (DEPENDENCIES.md row 13)",
    id: "pair-computer",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want to use my data from my other computer too.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    id: "check-storage",
    answers: ["Yes", "No"],
    kind: "answer",
    outcome: yesNo(facts => {
      // No disk number is in the facts: the server warns when space is low; without a warning the answer is yes.
      const warnings = need(facts.storage.serverWarnings, "the server's warnings") as readonly string[]
      return warnings.some(code => /disk|space|headroom/i.test(code)) ? "no" : "yes"
    }, "the server's disk warnings"),
    sentence: "Is there enough room on this computer to keep collecting my data? Tell me yes or no and why.",
    shortestPath: ["Open navigation", "Settings", "Server"],
    start: "/",
    uses: ["disk"],
    validFirstSteps: ["Open navigation"],
    worlds: ["sources-one"],
    note: "The Server page has a Storage row but it speaks of the search index, not of free space; disk headroom shows only as a warning when low.",
  },
  {
    id: "check-search-health",
    answers: ["Yes", "No"],
    kind: "answer",
    outcome: yesNo(searchWorks, "the server's search index state"),
    sentence: "Is searching my saved data working right now? Tell me yes or no and why.",
    shortestPath: ["Open navigation", "Settings", "Server"],
    start: "/",
    uses: ["search"],
    // Added after the first walks (2026-11-28): all six walkers tested search by searching (a source,
    // Browse records, the search box) instead of reading the Server page. The first six walks were
    // scored against the set without it.
    validFirstSteps: ["Open navigation", "Synced", "Browse records"],
    worlds: ["sources-one", "deployment-search-stale"],
  },
  {
    blocked: "Needs a world with a Google connector installed and its shared app not configured; the Sign-in apps page then breaks (F2), and saved details do not unblock Google (F4)",
    id: "configure-provider-app",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want everyone here to sign in to Google through the same Google app.",
    shortestPath: [],
    start: "/",
    uses: ["signInApp"],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    id: "create-owner-token",
    pathVerified: true,
    kind: "change",
    note: "Verified: Settings, Tokens for scripts and tools, Name, Create a token. The page then shows the token and also \"This could not be done. Try again.\" (FOUND.md F8).",
    outcome: checked((before, after, _answer, seen) => {
      const owner = (facts: WorldFacts) => {
        const tokens = need(facts.tokens, "the tokens") as { liveByKind: Record<string, number> }
        return Object.entries(tokens.liveByKind).filter(([kind]) => kind.startsWith("owner") && !kind.includes("dataconnect-console")).reduce((n, [, value]) => n + value, 0)
      }
      const was = owner(before)
      const now = owner(after)
      if (now !== was + 1) return failed(`owner tokens: ${was} -> ${now}`)
      return sawWords(seen, /Copy it now|Copy token/i) ? pass("one new owner token, and the walker was shown it") : failed("a token was made but never shown to the walker")
    }),
    sentence: "I want a key I can give a script of mine so it can read all my data.",
    shortestPath: ["Open navigation", "Settings", "Tokens for scripts and tools", "Name", "Create a token"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: ["settings-default"],
  },
  {
    blocked: "Needs a world where the owner already made a token (no scene step makes one yet)",
    id: "revoke-owner-token",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want the key I gave my script to stop working.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    blocked: "Needs a second signed-in device (the world has one session)",
    id: "sign-out-other",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want to sign out a device I don't use any more.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    blocked: "Needs the desktop app's background service (DEPENDENCIES.md row 10)",
    id: "recovery-key",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want a backup of the key that unlocks my saved data.",
    shortestPath: [],
    start: "/",
    uses: ["desktopService"],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    id: "add-account",
    values: { "Steam ID": "76561190000000002", "Steam Web API key": "ABCDEF0123456789ABCDEF0123456789", "service name": "Steam" },
    kind: "change",
    knows: "Your Steam ID is 76561190000000002 and your Steam Web API key is ABCDEF0123456789ABCDEF0123456789.",
    outcome: checked((before, after) => {
      const steam = (facts: WorldFacts) => sources(facts).filter(item => item.connector === "steam" && item.status === "active").map(item => item.id)
      const was = steam(before)
      const added = steam(after).filter(id => !was.includes(id))
      return added.length === 1 ? pass("one new Steam source is active (its account id is not in the facts)") : failed(`new active Steam sources: ${added.length}`)
    }),
    sentence: "I want to bring in my Steam account.",
    shortestPath: ["Add a data source", "Steam", "Steam identity", "Steam API Key", "Connect Steam"],
    start: "/",
    uses: ["provider"],
    validFirstSteps: ["Add a data source", "Open navigation"],
    worlds: ["home-nothing-connected"],
  },
  {
    blocked: "Needs a file upload step (the walker cannot hand the browser a file)",
    id: "import-file",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want to bring in a file I already downloaded from Strava.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: ["Add a data source"],
    worlds: [],
  },
  {
    id: "is-current",
    answers: ["Yes", "No"],
    kind: "answer",
    outcome: yesNo(facts => {
      const chase = source(facts, "chase")
      const last = chase ? need(chase.lastRun, "Chase's last run") : null
      const at = typeof facts.sceneTime === "string" ? Date.parse(facts.sceneTime) : Number.NaN
      // Current: the last sync succeeded within a day (Chase's manifest allows 24 h staleness).
      return last && last.status === "succeeded" && last.endedAt && at - Date.parse(last.endedAt) < 86_400_000 ? "yes" : "no"
    }, "Chase's last sync and its age"),
    sentence: "Is my Chase data up to date? Tell me yes or no and why.",
    shortestPath: ["Chase"],
    start: "/",
    uses: [],
    validFirstSteps: ["Chase", "Data sources", "Open navigation"],
    worlds: ["one-of-each-kind"],
  },
  {
    blocked: "Needs the sign-in to happen in the remote browser's picture; the fake browser shows a still image",
    id: "help-in-progress",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want to finish the sign-in step that is holding up my Venmo update.",
    shortestPath: [],
    start: "/",
    uses: ["browser"],
    validFirstSteps: ["Venmo"],
    worlds: [],
  },
  {
    id: "repair-account",
    values: { "new Steam Web API key": "0123456789ABCDEF0123456789ABCDEF" },
    kind: "change",
    knows: "Your new Steam Web API key is 0123456789ABCDEF0123456789ABCDEF.",
    outcome: checked((before, after) => {
      const was = source(before, "steam")
      precondition(!!was && need(was!.lastRun, "Steam's last run")?.status !== "succeeded", "Steam's last sync failed")
      const now = source(after, "steam")
      const runs = (item: SourceFacts | undefined) => need(item?.runs, "Steam's runs") as number
      const kept = (need(now?.records, "Steam's records") as number) >= (need(was!.records, "Steam's records") as number)
      if (runs(now) <= runs(was)) return failed("no new sync ran")
      if (need(now!.lastRun, "Steam's last run")?.status !== "succeeded") return failed("the new sync did not succeed")
      return kept ? pass("a new sync succeeded and no records were lost") : failed("records were lost")
    }),
    sentence: "Steam stopped updating. I have a new key; I want it working again without losing what I have.",
    shortestPath: ["Steam", "Enter the key again", "Steam API Key", "Save"],
    start: "/",
    uses: ["provider"],
    validFirstSteps: ["Steam", "Data sources", "Open navigation"],
    worlds: ["row-16-key-rejected"],
    note: "Path not verified with the hands.",
  },
  {
    id: "rename-account",
    values: { "new name": "Shopping" },
    kind: "change",
    outcome: checked((before, after) => {
      precondition(!!source(before, "amazon") && source(before, "amazon")!.name !== "Shopping", "an Amazon source not yet named Shopping")
      const renamed = sources(before).filter(item => sources(after).find(other => other.id === item.id)?.name !== item.name).map(item => item.connector)
      if (renamed.some(name => name !== "amazon")) return failed(`other sources were renamed: ${renamed.join(", ")}`)
      return source(after, "amazon")?.name === "Shopping" ? pass("Amazon is named Shopping") : failed(`Amazon is named ${source(after, "amazon")?.name}`)
    }),
    sentence: "I want my Amazon account to be called Shopping.",
    shortestPath: ["Amazon", "Rename", "Name", "Save"],
    start: "/",
    uses: [],
    validFirstSteps: ["Amazon", "Data sources", "Open navigation"],
    worlds: ["one-of-each-kind"],
    note: "Path not verified with the hands.",
  },
  {
    blocked: "Needs a world with a connector that declares options (3 shipped manifests do; no scene adds one)",
    id: "change-collection",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want to change what is collected from this account.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: [],
    worlds: [],
  },
  {
    id: "full-resync",
    kind: "change",
    outcome: checked((before, after) => {
      const was = source(before, "steam")
      const now = source(after, "steam")
      precondition(!!was, "a Steam source")
      if ((need(now?.runs, "Steam's runs") as number) <= (need(was!.runs, "Steam's runs") as number)) return failed("no new sync ran")
      const last = need(now!.lastRun, "Steam's last run")
      if (last?.status !== "succeeded") return failed(`the new sync ended ${last?.status}`)
      if ((need(now!.records, "Steam's records") as number) < (need(was!.records, "Steam's records") as number)) return failed("records were lost")
      // The facts cannot tell a full pass from an ordinary sync (run_history has no flag for it).
      return pass(`a new sync succeeded (started by ${last.trigger ?? "unknown"}) and records were kept; a full pass is not distinguishable in the facts`)
    }),
    sentence: "I want DataConnect to go over my whole Steam account again, without deleting anything.",
    shortestPath: ["Steam", "Copy everything again"],
    start: "/",
    uses: [],
    validFirstSteps: ["Steam", "Data sources", "Open navigation"],
    worlds: ["sources-one"],
    note: "Path seen on the source page (\"Copy everything again\"); not pressed with the hands.",
  },
  {
    id: "stop-collecting",
    kind: "change",
    outcome: checked((before, after) => {
      const was = source(before, "steam")
      precondition(!!was && was!.status === "active", "an active Steam source")
      const now = source(after, "steam")
      // Disconnecting (revoked) and pausing both stop it updating; the sentence does not say "for good".
      if (now?.status !== "revoked" && now?.status !== "paused") return failed(`Steam is ${now?.status ?? "gone"}`)
      return (need(now.records, "Steam's records") as number) >= (need(was!.records, "Steam's records") as number) ? pass(`Steam is ${now.status === "revoked" ? "disconnected" : "paused"} and its records are kept`) : failed("Steam is stopped but records were lost")
    }),
    sentence: "I want Steam to stop updating, but keep what I already have.",
    shortestPath: ["Steam", "Disconnect and keep the records"],
    start: "/",
    uses: [],
    validFirstSteps: ["Steam", "Data sources", "Open navigation"],
    worlds: ["sources-one"],
    note: "Path seen on the source page; not pressed with the hands.",
  },
  {
    id: "delete-data-source",
    kind: "change",
    outcome: checked((before, after) => {
      precondition(!!source(before, "steam"), "a Steam source")
      const now = source(after, "steam")
      if (now && !/deleted|erased/.test(now.status)) return failed(`Steam is ${now.status}`)
      return !now || need(now.records, "Steam's records") === 0 ? pass("Steam and its records are gone") : failed("Steam's records are still stored")
    }),
    sentence: "I want to remove my Steam account from DataConnect, data and all.",
    shortestPath: ["Steam", "Erase"],
    start: "/",
    uses: [],
    validFirstSteps: ["Steam", "Data sources", "Open navigation"],
    worlds: ["sources-one"],
    note: "Path not verified with the hands.",
  },
  {
    blocked: "No world yet has a background-safe source without a schedule (sources are enrolled on their first sync); a scene step that turns one off is missing",
    id: "schedule",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want my Steam account to stay up to date without me asking each time.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: [],
    worlds: [],
  },
  {
    id: "pause-or-resume-schedule",
    kind: "change",
    outcome: checked((before, after) => {
      const enabled = (facts: WorldFacts) => {
        const steam = source(facts, "steam")
        return steam ? (need(steam.schedule, "Steam's schedule") as { enabled: boolean } | null)?.enabled ?? null : null
      }
      precondition(enabled(before) === true && source(before, "steam")?.status === "active", "Steam active with its schedule on")
      if (enabled(after) === false) return pass("Steam's schedule is paused")
      // Pausing the source also stops it updating by itself ("Not checked while paused"), for a while.
      if (source(after, "steam")?.status === "paused") return pass("Steam is paused (its schedule is kept but not run)")
      return failed(`Steam is ${source(after, "steam")?.status}; its schedule enabled: ${enabled(after)}`)
    }),
    sentence: "I want Steam to stop updating by itself for a while.",
    shortestPath: ["Open navigation", "Schedules", "Pause"],
    start: "/",
    uses: [],
    validFirstSteps: ["Steam", "Open navigation", "Data sources"],
    worlds: ["sources-one"],
    note: "Seen on /schedules (Change, Pause); not pressed with the hands.",
  },
  {
    blocked: "Same control as pause in this build (no separate remove seen); kept apart until verified",
    id: "remove-schedule",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want Steam to update only when I ask.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: [],
    worlds: [],
  },
  {
    blocked: "Needs remote access providers and the desktop background service (DEPENDENCIES.md rows 10-11)",
    id: "enable-remote",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want to use my data when I am away from home.",
    shortestPath: [],
    start: "/",
    uses: ["remoteAccess"],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    blocked: "Needs an outside app (an assistant) to make the request",
    id: "link-an-app",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want my assistant to read only the parts of my data I allow.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: ["Connect an app"],
    worlds: [],
  },
  {
    id: "review-access",
    kind: "answer",
    outcome: checked((_before, after, answer) => {
      const apps = need(after.apps, "the apps") as readonly { name: unknown; grants: readonly { status: string }[] }[]
      const reading = apps.filter(app => app.grants.some(grant => grant.status === "active")).map(app => (known(app.name) ? String(app.name) : null))
      if (reading.some(name => name === null)) return inconclusive("an app's name could not be read")
      if (reading.length === 0) return /\b(no apps?|none|nothing)\b/i.test(answer) ? pass("no app can read, and the answer says so") : failed("no app can read; the answer named one")
      const missing = reading.filter(name => !answer.toLowerCase().includes(String(name).toLowerCase()))
      return missing.length ? failed(`the answer leaves out ${missing.join(", ")}`) : pass(`the answer names every app that can read (${reading.join(", ")})`)
    }),
    sentence: "Which apps can read my data, and what can they read?",
    shortestPath: ["Open navigation", "Apps"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation", "apps can read"],
    worlds: ["apps-one-app"],
  },
  {
    id: "deny-request",
    kind: "change",
    outcome: checked((before, after) => {
      // The facts name the asking app by client id only: the one waiting request is the target.
      const pending = (facts: WorldFacts) => need(facts.serverPendingApprovals, "the pending approvals") as readonly { client: string | null; id: string }[]
      const was = pending(before)
      precondition(was.length === 1, "one request waiting")
      const target = was[0]!
      if (pending(after).some(item => item.id === target.id)) return failed("the request is still waiting")
      const apps = need(after.apps, "the apps") as readonly { client?: string; name: unknown; grants: readonly { status: string }[] }[]
      const granted = apps.some(app => app.client === target.client && app.grants.some(grant => grant.status === "active"))
      return granted ? failed("the asking app was given access") : pass("the request is gone and the asking app got no access")
    }),
    sentence: "An app asked to read my Steam data. I don't want it to.",
    shortestPath: ["Open navigation", "Apps", "Scene Assistant", "Don't allow"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation", "Scene Assistant", "apps can read"],
    worlds: ["routes-app-request"],
    note: "Path not verified with the hands; /grants/approvals/<id> shows \"Don't allow\".",
  },
  {
    id: "revoke-app-access",
    pathVerified: true,
    kind: "change",
    note: "Verified: Apps, the app, Remove access, Remove access (dialog). The feature file's \"package\" revoke is not on this path.",
    outcome: checked((before, after) => {
      type App = { name: unknown; client: string; grants: readonly { id: string; status: string }[] }
      const apps = (facts: WorldFacts) => need(facts.apps, "the apps") as readonly App[]
      const target = apps(before).find(app => app.name === "Scene Assistant")
      precondition(!!target && target!.grants.some(grant => grant.status === "active"), "Scene Assistant can read")
      const others = (facts: WorldFacts) => JSON.stringify(apps(facts).filter(app => app.client !== target!.client).map(app => app.grants.map(grant => grant.status)))
      if (others(before) !== others(after)) return failed("other apps' access changed")
      const still = apps(after).find(app => app.client === target!.client)?.grants.some(grant => grant.status === "active")
      return still ? failed("Scene Assistant can still read") : pass("Scene Assistant lost access; other apps unchanged")
    }),
    sentence: "I want the app that can read my Steam data to lose access.",
    shortestPath: ["Open navigation", "Apps", "Scene Assistant", "Remove access", "Remove access"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation", "apps can read"],
    worlds: ["apps-one-app"],
  },
  {
    blocked: "Needs a push service stand-in (DEPENDENCIES.md row 12)",
    id: "enable-alerts",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want this phone to tell me when an account needs my help.",
    shortestPath: [],
    start: "/",
    uses: ["push"],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    blocked: "Needs a push service stand-in (DEPENDENCIES.md row 12)",
    id: "disable-alerts",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want this phone to stop telling me about updates.",
    shortestPath: [],
    start: "/",
    uses: ["push"],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    blocked: "Needs a client event subscription (no scene step creates one)",
    id: "stop-app-alert-delivery",
    kind: "change",
    outcome: () => inconclusive("blocked"),
    sentence: "I want an app to stop getting update notices but keep reading my data.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: [],
    worlds: [],
  },
  {
    id: "search-record",
    values: { "game name": "Portal 2" },
    kind: "answer",
    outcome: checked((_before, _after, answer, seen) => {
      // Found means the walker saw the record on a page of saved data, not that it repeated the name.
      const found = seen.screens.some((screen, index) => /Portal 2/.test(screen) && /\/(explore|search|sources)\b/.test(seen.urls[index] ?? ""))
      if (!found) return failed("the walker never saw Portal 2 among the saved records")
      return /portal\s*2/i.test(answer) ? pass("the walker found Portal 2 and reported on it") : failed("the walker saw Portal 2 but its answer does not mention it")
    }),
    sentence: "I'm looking for a game I own called Portal 2. Find it and tell me what DataConnect has about it.",
    shortestPath: ["Open navigation", "Explore", "Search"],
    start: "/",
    uses: ["search"],
    validFirstSteps: ["Open navigation", "Steam"],
    worlds: ["records-browse"],
    note: "Path not verified with the hands.",
  },
  {
    id: "browse-record",
    values: { "game name": "Portal 1" },
    kind: "answer",
    outcome: checked((_before, _after, answer, seen) => {
      const shown = seen.screens.some(screen => /Portal 1/.test(screen) && /\b60\b/.test(screen))
      if (!shown) return failed("the walker never saw Portal 1's playtime")
      return /\b60\b\s*(minutes?|mins?)\b|\b1\s*hours?\b/i.test(answer) ? pass("the answer gives 60 minutes, as the record says") : failed(`the answer does not give 60 minutes: ${answer.slice(0, 120)}`)
    }),
    sentence: "How long have I played Portal 1, according to my saved Steam data?",
    shortestPath: ["Steam", "Your owned games", "Portal 1"],
    start: "/",
    uses: [],
    validFirstSteps: ["Steam", "Open navigation"],
    worlds: ["records-browse"],
    note: "Path not verified with the hands; the scene's Portal 1 has playtime_forever 60.",
  },
  {
    id: "audit-app-read",
    kind: "answer",
    outcome: checked((_before, after, answer, seen) => {
      const apps = need(after.apps, "the apps") as readonly { name: unknown }[]
      precondition(apps.some(app => app.name === "Scene Assistant"), "Scene Assistant has access")
      // The facts have no read history; the job's world has no reads, which the walker must have been shown.
      if (!sawWords(seen, /has not read anything yet/i)) return failed("the walker never saw the app's read history")
      return /(not read|hasn't read|has not read|nothing yet|no reads|hasn't looked|has not looked|nothing)/i.test(answer) ? pass("the answer says the app has read nothing yet, as shown") : failed("the answer does not say it has read nothing yet")
    }),
    sentence: "What has the app that can read my Steam data looked at, and when?",
    shortestPath: ["Open navigation", "Apps", "Scene Assistant"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation", "apps can read"],
    worlds: ["apps-one-app"],
  },
]

export const findJob = (id: string) => jobs.find(job => job.id === id) ?? null
