// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  RefreshTokenProbe,
  ServerInputs,
  ReadinessStatus,
} from "../components/deployment-readiness-rows.ts"
export interface PlainCheck {
  name: string
  sentence: string
  status: ReadinessStatus
  action?: string
  href?: string
}
/** "Slack", "Slack and Codex", "Slack, Codex and Gmail". */
function joinNames(names: readonly string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}

const groups = (n: number) => `${n} ${n === 1 ? "group" : "groups"}`

/** What the owner can act on: how many groups failed or are parked, why, and in which sources. */
function stuckGroupsSentence(health: { behind_sources: readonly string[]; failed_groups?: number; last_reason?: string | null; parked_groups?: number }): string | null {
  const failed = health.failed_groups ?? 0
  const parked = health.parked_groups ?? 0
  if (failed + parked === 0) return null
  const sources = health.behind_sources.length > 0 ? ` (sources: ${joinNames(health.behind_sources)})` : ""
  const parts: string[] = []
  if (failed > 0) {
    parts.push(`${groups(failed)} could not be indexed${sources}.${health.last_reason ? ` Last reason: ${health.last_reason}.` : ""}`)
  }
  if (parked > 0) {
    parts.push(`${groups(parked)} ${parked === 1 ? "is" : "are"} parked and will not be indexed until resumed${failed > 0 ? "" : sources}.`)
  }
  return parts.join(" ")
}

function storageCheck(inputs: ServerInputs): PlainCheck {
  const health = inputs.vectorIndexHealth
  const noIndexYet =
    inputs.vectorIndexKind === null && inputs.vectorIndexState === null
  if (health && !noIndexYet) {
    switch (health.kind) {
      case "catching_up":
        return {
          name: "Storage",
          status: "info",
          sentence: "Search is catching up on new records. Nothing to do.",
        }
      case "behind": {
        const stuck = stuckGroupsSentence(health)
        if (stuck) return { name: "Storage", status: "warn", sentence: stuck }
        // Naming the sources is what the owner can act on; a stopped
        // rebuild is the one cause a restart really fixes.
        return health.behind_sources.length > 0
          ? {
              name: "Storage",
              status: "warn",
              sentence: `Search is missing recent records from ${joinNames(health.behind_sources)}.`,
            }
          : {
              name: "Storage",
              status: "warn",
              sentence: "Search is missing recent records. A rebuild stopped part way.",
              action: "Restart DataConnect.",
            }
      }
      case "broken":
        // A restart re-runs the startup rebuild, which fixes a model mismatch;
        // it cannot set up a search model that is not there, and no model
        // means search by meaning is off, which the Search row already says
        // is a normal state. So it is stated, not flagged.
        return health.cause === "profile_mismatch"
          ? {
              name: "Storage",
              status: "warn",
              sentence: health.cause_detail
                ? `The search index needs attention. It was ${health.cause_detail}.`
                : "The search index needs attention. It was built with a different search model than the one now in use.",
              action: "Restart DataConnect.",
            }
          : {
              name: "Storage",
              status: "ok",
              sentence: "Search by meaning is off because no search model is set up, so its index is not being updated.",
            }
      case "ok":
        break
    }
  }
  const unknownIndex = !health && inputs.vectorIndexKind !== null && inputs.vectorIndexState === null
  const rebuilding = !health && inputs.vectorIndexState === "building"
  return {
    name: "Storage",
    status: (inputs.vectorIndexState === "stale" && !health) || unknownIndex || rebuilding ? "warn" : "ok",
    sentence:
      inputs.vectorIndexState === "building"
        ? "The search index is being rebuilt. Search may miss recent records until it finishes."
        : inputs.vectorIndexState === "stale" && !health
          ? "DataConnect could not tell why search may be missing recent records."
          : noIndexYet
            ? "Your data is stored. A search index has not been set up yet."
            : unknownIndex
              ? "Your data is stored. DataConnect could not check the search index."
              : "Your data is stored. No search-index problems were reported.",
    ...(rebuilding
      ? { action: "Check again.", href: "/deployment" }
      : (inputs.vectorIndexState === "stale" && !health) || unknownIndex
        ? { action: "Restart DataConnect." }
        : {}),
  }
}

export function plainServerChecks(
  inputs: ServerInputs,
  address: string | null,
  probe: RefreshTokenProbe,
  desktop = false
): PlainCheck[] {
  const expected = inputs.referenceOriginConfigured
  const mismatch =
    address &&
    expected &&
    address.replace(/\/$/, "") !== expected.replace(/\/$/, "")
  const warm = inputs.embeddingWarmStatus
  const searchOff =
    !inputs.embeddingBackendConfigured ||
    warm?.mode === "lexical_only" ||
    (inputs.embeddingModelCachePresent === false &&
      inputs.embeddingDownloadAllowed === false)
  const searchStatus = searchOff
      ? "ok"
      : inputs.embeddingBackendAvailable && inputs.embeddingModelCachePresent
        ? "ok"
        : warm?.status === "downloading" || warm?.status === "not_started"
          ? "info"
          : "warn" as const;
  return [
    {
      name: "Password",
      status: inputs.ownerPasswordProvenance === "absent" ? "error" : "ok",
      sentence:
        inputs.ownerPasswordProvenance === "absent"
          ? "No password is set. Anyone who can open this address can open DataConnect."
          : "A password protects DataConnect.",
      ...(inputs.ownerPasswordProvenance === "absent"
        ? { action: "Set a password", href: "/settings/sign-in" }
        : {}),
    },
    {
      name: "Address",
      status: mismatch ? "error" : address ? "ok" : "unknown",
      sentence: mismatch
        ? `This browser reached DataConnect at ${address}, but DataConnect expects ${expected}. Apps may fail to connect until they match.`
        : address
          ? `DataConnect is at ${expected || address}.`
          : "Checking the address…",
      ...(mismatch
        ? { action: desktop ? "Open remote access" : "Change the address where DataConnect is installed.", ...(desktop ? { href: "/settings/remote-access" } : {}) }
        : {}),
    },
    storageCheck(inputs),
    {
      name: "Search",
      status: searchStatus,
      sentence: searchOff
        ? "Search by words works. Search by meaning is off."
        : inputs.embeddingBackendAvailable && inputs.embeddingModelCachePresent
          ? "Search by words and by meaning works."
          : warm?.status === "failed"
            ? "Search by meaning could not start. Search by words still works."
            : warm?.status === "downloading"
              ? "Search by meaning is getting ready. Search by words works."
              : warm?.status === "not_started"
                ? "Search by meaning has not started yet. Search by words works."
                : "DataConnect could not check search by meaning. Search by words works.",
      ...(searchStatus === "warn" ? { action: "Restart DataConnect." } : {}),
    },
    {
      name: "Apps staying connected",
      status:
        probe.state === "loading"
          ? "unknown"
          : probe.state === "unreachable"
            ? "warn"
            : probe.refreshTokenSupported
              ? "ok"
              : "error",
      sentence:
        probe.state === "loading"
          ? "Checking whether apps can stay connected…"
          : probe.state === "unreachable"
            ? "DataConnect could not check whether apps can stay connected."
            : probe.refreshTokenSupported
              ? "Apps can stay connected without asking you again."
              : "This version of DataConnect is too old for apps to stay connected. Update DataConnect.",
      ...(probe.state === "unreachable"
        ? { action: "Check again.", href: "/deployment" }
        : {}),
    },
  ]
}
export function checksHeadline(rows: PlainCheck[]): string {
  const blocked = rows.filter(row => row.status === "error").length
  const attention = rows.filter(row => row.status === "warn").length
  if (blocked)
    return `DataConnect can’t work until ${blocked} ${blocked === 1 ? "thing is" : "things are"} fixed.`
  if (attention)
    return `${attention} ${attention === 1 ? "check needs" : "checks need"} attention.`
  if (rows.some(row => row.status === "unknown")) return "Checking DataConnect…"
  if (rows.some(row => row.status === "info"))
    return "Search by meaning is still getting ready."
  return "Everything is working."
}
export function buildServerPractice(state: string) {
  if (
    !["fine", "search-off", "attention", "blocked", "checking"].includes(state)
  )
    return null
  const inputs: ServerInputs = {
    databasePath: "",
    diskHeadroom: [],
    embeddingBackendAvailable: true,
    embeddingBackendConfigured: state !== "search-off",
    embeddingDownloadAllowed: true,
    embeddingModelCachePresent: state !== "attention",
    ownerPasswordProvenance: state === "blocked" ? "absent" : "redacted",
    referenceOriginConfigured: "https://dataconnect.example",
    vectorIndexKind: "sqlite-vec",
    vectorIndexState: "built",
    ...(state === "attention"
      ? {
          embeddingWarmStatus: {
            mode: "semantic",
            status: "failed",
            error: "practice",
          } as ServerInputs["embeddingWarmStatus"],
        }
      : {}),
  }
  return {
    inputs,
    address: state === "checking" ? null : "https://dataconnect.example",
    probe:
      state === "checking"
        ? ({ state: "loading" } as RefreshTokenProbe)
        : ({
            state: "loaded",
            refreshTokenSupported: true,
          } as RefreshTokenProbe),
  }
}
