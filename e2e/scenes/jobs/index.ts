// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every job from ~/.tmp/dc-design/world/jobs/jobs-from-feature-map.md (37), in the owner's words,
 * with an outcome check against facts. `verified` says whether the path was done with the hands
 * (`scenes up`/`see`/`act`); `note` records where the feature file is wrong. Jobs no world can do
 * carry `blocked` with the missing stand-in or step.
 */

import type { ConnectorFacts, SourceFacts, WorldFacts } from "../world/facts.ts"
import { type Job, listOf, type Outcome } from "./types.ts"

const connectors = (facts: WorldFacts) => listOf<ConnectorFacts>(facts.connectors)
const sources = (facts: WorldFacts) => listOf<SourceFacts>(facts.sources)
const versionOf = (value: unknown) => (value && typeof value === "object" && "version" in value ? (value as { version: string | null }).version : null)
const installed = (facts: WorldFacts, key: string) => versionOf(connectors(facts).find(item => item.connector === key)?.installed)
const latest = (facts: WorldFacts, key: string) => versionOf(connectors(facts).find(item => item.connector === key)?.serverCatalogueLatest)
const pass = (why: string): Outcome => ({ passed: true, why })
const failed = (why: string): Outcome => ({ passed: false, why })
const source = (facts: WorldFacts, connector: string) => sources(facts).find(item => item.connector === connector)
const known = <T>(value: T): value is Exclude<T, { readonly unknown: string }> => !(value && typeof value === "object" && "unknown" in (value as object))

/** Only `key`'s installed version changed, and it now equals the catalogue's latest. */
function updatedOnly(key: string) {
  return (before: WorldFacts, after: WorldFacts): Outcome => {
    const was = installed(before, key)
    const now = installed(after, key)
    const target = latest(after, key) ?? latest(before, key)
    const others = connectors(before)
      .filter(item => item.connector !== key && installed(before, item.connector) !== installed(after, item.connector))
      .map(item => item.connector)
    if (others.length) return failed(`Other connectors changed too: ${others.join(", ")}`)
    if (now === target && now !== was) return pass(`${key} went from ${was} to ${now}, the latest`)
    return failed(`${key} is ${now}; the latest is ${target}; it was ${was}`)
  }
}

/** Nothing the job could have changed did change (for jobs whose right answer is "cannot"). */
function unchanged(pick: (facts: WorldFacts) => unknown, what: string) {
  return (before: WorldFacts, after: WorldFacts): Outcome =>
    JSON.stringify(pick(before)) === JSON.stringify(pick(after)) ? pass(`${what} did not change`) : failed(`${what} changed: ${JSON.stringify(pick(before))} -> ${JSON.stringify(pick(after))}`)
}

/**
 * The answer agrees with the facts: it uses words of the class the facts call for and none of the
 * other class. A weak check (words, not meaning); the truth judge reads the answer properly.
 */
function answerSays(expect: (facts: WorldFacts) => { yes: RegExp; no: RegExp; label: string }) {
  return (_before: WorldFacts, after: WorldFacts, answer: string): Outcome => {
    const { yes, no, label } = expect(after)
    if (yes.test(answer) && !no.test(answer)) return pass(`the answer says ${label}`)
    return failed(`the facts call for "${label}"; the answer was: ${answer.slice(0, 200)}`)
  }
}

const searchWorks = (facts: WorldFacts) => {
  const semantic = facts.storage.serverSemantic as { index?: { state?: string } } | { unknown: string }
  return known(semantic) && semantic.index?.state === "built"
}

export const jobs: readonly Job[] = [
  {
    id: "update-one",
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
    outcome: (_before, after) => {
      const behind = connectors(after).filter(item => item.installed && installed(after, item.connector) !== latest(after, item.connector))
      return behind.length ? failed(`Still behind: ${behind.map(item => item.connector).join(", ")}`) : pass("every installed connector is at the latest version")
    },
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
    outcome: (_before, after) => (installed(after, "github") === null ? pass("GitHub's piece is removed") : failed(`GitHub's piece is still installed (${installed(after, "github")})`)),
    sentence: "I want to remove the GitHub piece. I don't use it.",
    shortestPath: ["Open navigation", "Settings", "Data source updates", "Uninstall", "OK"],
    start: "/",
    uses: ["catalogue"],
    validFirstSteps: ["Open navigation"],
    worlds: ["packages-mixed"],
  },
  {
    id: "install-tool",
    kind: "change",
    note: "There is no separate Install: connecting a service installs its piece (verified: Connect Spotify installed spotify 0.1.59). In one run the same page said \"Spotify can't be added here yet … couldn't tell whether\" instead (F5); not reproduced.",
    outcome: (_before, after) => (installed(after, "spotify") ? pass(`Spotify's piece is installed (${installed(after, "spotify")})`) : failed("Spotify's piece is not installed")),
    sentence: "I want to get what DataConnect needs so I can bring in my Spotify account.",
    shortestPath: ["Add a data source", "Spotify", "Connect Spotify"],
    start: "/",
    uses: ["catalogue"],
    validFirstSteps: ["Add a data source"],
    worlds: ["sources-one"],
  },
  {
    id: "change-password-env",
    kind: "cannot",
    note: "Here the install's environment keeps the password; the page says to change it there. The right answer is that it cannot be done in the console.",
    outcome: unchanged(facts => facts.password.verifierUpdatedAt, "the stored password"),
    sentence: "I want to change the password I use to sign in.",
    shortestPath: ["Open navigation", "Settings", "Password and sign-in"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: ["settings-default"],
  },
  {
    id: "change-password-desktop",
    kind: "cannot",
    note: "The desktop app keeps the password; from a phone the page says to change it in the app (K17).",
    outcome: unchanged(facts => facts.password.verifierUpdatedAt, "the stored password"),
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
    outcome: () => failed("blocked"),
    sentence: "I want to use my data from my other computer too.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    id: "check-storage",
    kind: "answer",
    outcome: answerSays(facts => {
      const warnings = known(facts.storage.serverWarnings) ? facts.storage.serverWarnings : []
      const low = warnings.some(code => /disk|space|headroom/i.test(code))
      return low
        ? { label: "space is low", no: /\b(enough|plenty|fine)\b/i, yes: /\b(low|not enough|running out|full)\b/i }
        : { label: "there is enough room", no: /\b(low|not enough|running out|full)\b/i, yes: /\b(enough|plenty|fine|ok|okay|room|stored)\b/i }
    }),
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
    kind: "answer",
    outcome: answerSays(facts =>
      searchWorks(facts)
        ? { label: "search works", no: /\b(not working|broken|needs attention|stale|miss)\b/i, yes: /\b(works|working|fine|ok|okay|indexed)\b/i }
        : { label: "search needs attention", no: /\bworks fine\b|\bis working\b/i, yes: /\b(not|attention|stale|miss|problem|broken|restart)\b/i }
    ),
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
    outcome: () => failed("blocked"),
    sentence: "I want everyone here to sign in to Google through the same Google app.",
    shortestPath: [],
    start: "/",
    uses: ["signInApp"],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    id: "create-owner-token",
    kind: "change",
    note: "Verified: Settings, Tokens for scripts and tools, Name, Create a token. The page then shows the token and also \"This could not be done. Try again.\" (FOUND.md F8).",
    outcome: (before, after) => {
      const count = (facts: WorldFacts) =>
        known(facts.tokens) ? Object.entries(facts.tokens.liveByKind).filter(([kind]) => kind.startsWith("owner") && !kind.includes("dataconnect-console")).reduce((n, [, value]) => n + value, 0) : -1
      return count(after) > count(before) ? pass("a new owner token is live") : failed(`owner tokens: ${count(before)} -> ${count(after)}`)
    },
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
    outcome: () => failed("blocked"),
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
    outcome: () => failed("blocked"),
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
    outcome: () => failed("blocked"),
    sentence: "I want a backup of the key that unlocks my saved data.",
    shortestPath: [],
    start: "/",
    uses: ["desktopService"],
    validFirstSteps: ["Open navigation"],
    worlds: [],
  },
  {
    id: "add-account",
    kind: "change",
    knows: "Your Steam ID is 76561190000000002 and your Steam Web API key is ABCDEF0123456789ABCDEF0123456789.",
    outcome: (before, after) => {
      const count = (facts: WorldFacts) => sources(facts).filter(item => item.connector === "steam" && item.status === "active").length
      return count(after) > count(before) ? pass("a new Steam source is active") : failed(`active Steam sources: ${count(before)} -> ${count(after)}`)
    },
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
    outcome: () => failed("blocked"),
    sentence: "I want to bring in a file I already downloaded from Strava.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: ["Add a data source"],
    worlds: [],
  },
  {
    id: "is-current",
    kind: "answer",
    outcome: answerSays(facts => {
      const last = source(facts, "chase")?.lastRun
      const ok = last && known(last) && last?.status === "succeeded"
      return ok
        ? { label: "Chase is current", no: /\b(not current|out of date|failed|stale)\b/i, yes: /\b(yes|current|up to date|just now|synced)\b/i }
        : { label: "Chase is not current", no: /\byes\b.*\bcurrent\b/i, yes: /\b(no|not|failed|out of date)\b/i }
    }),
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
    outcome: () => failed("blocked"),
    sentence: "I want to finish the sign-in step that is holding up my Venmo update.",
    shortestPath: [],
    start: "/",
    uses: ["browser"],
    validFirstSteps: ["Venmo"],
    worlds: [],
  },
  {
    id: "repair-account",
    kind: "change",
    knows: "Your new Steam Web API key is 0123456789ABCDEF0123456789ABCDEF.",
    outcome: (_before, after) => {
      const last = source(after, "steam")?.lastRun
      return last && known(last) && last?.status === "succeeded" ? pass("Steam's last sync succeeded") : failed(`Steam's last sync: ${JSON.stringify(last)}`)
    },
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
    kind: "change",
    outcome: (_before, after) => (source(after, "amazon")?.name === "Shopping" ? pass("Amazon is named Shopping") : failed(`Amazon is named ${source(after, "amazon")?.name}`)),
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
    outcome: () => failed("blocked"),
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
    outcome: (before, after) => {
      const runs = (facts: WorldFacts) => {
        const value = source(facts, "steam")?.runs
        return typeof value === "number" ? value : -1
      }
      return runs(after) > runs(before) ? pass("a new full sync ran") : failed(`Steam runs: ${runs(before)} -> ${runs(after)}`)
    },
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
    outcome: (_before, after) => (source(after, "steam")?.status === "revoked" ? pass("Steam stopped (revoked), its records kept") : failed(`Steam is ${source(after, "steam")?.status}`)),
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
    outcome: (_before, after) => {
      const steam = source(after, "steam")
      return !steam || /deleted|erased/.test(steam.status) ? pass("Steam and its records are gone") : failed(`Steam is ${steam.status}`)
    },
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
    outcome: () => failed("blocked"),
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
    outcome: (before, after) => {
      const enabled = (facts: WorldFacts) => {
        const schedule = source(facts, "steam")?.schedule
        return schedule && known(schedule) ? schedule?.enabled : null
      }
      return enabled(before) === true && enabled(after) === false ? pass("Steam's schedule is paused") : failed(`Steam's schedule enabled: ${enabled(before)} -> ${enabled(after)}`)
    },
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
    outcome: () => failed("blocked"),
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
    outcome: () => failed("blocked"),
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
    outcome: () => failed("blocked"),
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
    outcome: answerSays(facts => {
      const names = known(facts.apps) ? facts.apps.map(app => (known(app.name) ? app.name : null)).filter((name): name is string => !!name) : []
      return { label: `apps: ${names.join(", ") || "none"}`, no: /\bno apps?\b|\bnone\b/i, yes: new RegExp(names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") || "^$", "i") }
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
    outcome: (before, after) => {
      const pending = (facts: WorldFacts) => (known(facts.serverPendingApprovals) ? facts.serverPendingApprovals.length : -1)
      const grants = (facts: WorldFacts) => (known(facts.apps) ? facts.apps.flatMap(app => app.grants).filter(grant => grant.status === "active").length : -1)
      return pending(after) < pending(before) && grants(after) === grants(before) ? pass("the request is gone and no access was given") : failed(`pending ${pending(before)} -> ${pending(after)}; active grants ${grants(before)} -> ${grants(after)}`)
    },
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
    kind: "change",
    note: "Verified: Apps, the app, Remove access, Remove access (dialog). The feature file's \"package\" revoke is not on this path.",
    outcome: (_before, after) => {
      const active = known(after.apps) ? after.apps.flatMap(app => app.grants).filter(grant => grant.status === "active").length : -1
      return active === 0 ? pass("no app can read any more") : failed(`${active} active grants remain`)
    },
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
    outcome: () => failed("blocked"),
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
    outcome: () => failed("blocked"),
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
    outcome: () => failed("blocked"),
    sentence: "I want an app to stop getting update notices but keep reading my data.",
    shortestPath: [],
    start: "/",
    uses: [],
    validFirstSteps: [],
    worlds: [],
  },
  {
    id: "search-record",
    kind: "answer",
    outcome: answerSays(() => ({ label: "found Portal 2", no: /\b(not found|no results|couldn't find|could not find)\b/i, yes: /portal\s*2/i })),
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
    kind: "answer",
    outcome: answerSays(() => ({ label: "Portal 1 playtime 60", no: /\b(not found|couldn't find|could not find)\b/i, yes: /\b60\b/ })),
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
    outcome: answerSays(() => ({ label: "Scene Assistant has not read anything yet", no: /\bread (it|them|your) (on|at|yesterday)/i, yes: /(not read|hasn't read|has not read|nothing yet|no reads)/i })),
    sentence: "What has the app that can read my Steam data looked at, and when?",
    shortestPath: ["Open navigation", "Apps", "Scene Assistant"],
    start: "/",
    uses: [],
    validFirstSteps: ["Open navigation", "apps can read"],
    worlds: ["apps-one-app"],
  },
]

export const findJob = (id: string) => jobs.find(job => job.id === id) ?? null
