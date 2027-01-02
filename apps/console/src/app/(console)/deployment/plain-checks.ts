// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords, joinList } from "@pdpp/display/plain-words";
import { DISK_WARN_BYTES, formatBytes, INTEL_MAC_SEARCH_SENTENCE } from "../components/deployment-readiness-rows.ts";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";
import type {
  DiskHeadroomInputs,
  RefreshTokenProbe,
  ServerInputs,
  ReadinessStatus,
} from "../components/deployment-readiness-rows.ts"
/** Derive the display-only address from an observed HTTP(S) scheme and authority. */
export function observedServerAddress(protocol: string | null, host: string | null): string | null {
  if ((protocol !== "https" && protocol !== "http") || !host || /[\s,/?#@\\]/.test(host)) return null;
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return null;
  }
}

const BROWSER_REFRESH_CHECK_ID = "browser-refresh";

export interface PlainCheck {
  id?: string
  name: string
  sentence: string
  status: ReadinessStatus
  couldNotRun?: boolean
  /** What could not be checked, to complete "DataConnect could not check …". */
  unchecked?: string
  action?: string
  href?: string
}
function freeSpaceCheck(disk: DiskHeadroomInputs | undefined, database = false): PlainCheck {
  const name = database ? "Free space (database)" : "Free space";
  const place = database ? "the database disk" : "the DataConnect data disk";
  const free = disk?.freeBytesOnDataFs;
  // No path named: the database may be on another computer. That is a fact to know, not a check that failed.
  if (database && !disk) {
    return {
      name, status: "info",
      sentence: "DataConnect does not know how much space the database disk has.",
      action: "To see it here, set PDPP_PG_DISK_PATH to a folder on that disk.",
    };
  }
  if (typeof free !== "number" || !Number.isFinite(free) || free < 0) {
    return {
      name, status: "info", couldNotRun: true,
      unchecked: database ? "database free space" : "free space",
      sentence: `DataConnect could not measure free space on ${place}.`,
    };
  }
  const low = free < DISK_WARN_BYTES;
  return {
    name, status: low ? "warn" : "ok",
    sentence: `${formatBytes(free)} free on ${place}.${low ? " Disk space is running low." : ""}`,
    ...(low ? { action: "Make more room on this disk before updating or restarting DataConnect." } : {}),
  };
}

function freeSpaceChecks(inputs: ServerInputs): PlainCheck[] {
  const data = inputs.diskHeadroom.find(disk => disk.mountLabel !== "postgres");
  const database = inputs.diskHeadroom.find(disk => disk.mountLabel === "postgres");
  return [freeSpaceCheck(data), ...(inputs.databaseBackend === "postgres" || database ? [freeSpaceCheck(database, true)] : [])];
}

function storageChecks(inputs: ServerInputs, language: string): PlainCheck[] {
  const health = inputs.vectorIndexHealth
  if (health?.kind === "behind") {
    if (health.source_failures?.length) {
      return health.source_failures.map((source) => ({
        id: `index:${source.connector_id}`,
        name: source.name,
        status: "warn",
        sentence: source.reason
          ? `Search could not index recent records. ${source.reason.charAt(0).toUpperCase()}${source.reason.slice(1)}.`
          : "Search is missing recent records. DataConnect could not check why.",
      }))
    }
    if ((health.failed_groups ?? 0) + (health.parked_groups ?? 0) > 0) {
      const names = health.behind_sources.length ? health.behind_sources : ["Search index"]
      return names.map((name) => ({
        id: `index:${name}`,
        name,
        status: "warn",
        sentence: "Search is missing recent records. DataConnect could not check why.",
      }))
    }
  }
  return [storageCheck(inputs, language)]
}

function storageCheck(inputs: ServerInputs, language: string): PlainCheck {
  const health = inputs.vectorIndexHealth
  const noIndexYet =
    inputs.vectorIndexKind === null && inputs.vectorIndexState === null
  if (health && !noIndexYet) {
    switch (health.kind) {
      case "catching_up":
        return {
          name: "Search index",
          status: "info",
          sentence: "Search is catching up on new records. Nothing to do.",
        }
      case "behind": {
        // Naming the sources is what the owner can act on; a stopped
        // rebuild is the one cause a restart really fixes.
        return health.behind_sources.length > 0
          ? {
              name: "Search index",
              status: "warn",
              sentence: `Search is missing recent records from ${joinList(health.behind_sources, language)}.`,
            }
          : {
              name: "Search index",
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
              name: "Search index",
              status: "warn",
              sentence: health.cause_detail
                ? `The search index needs attention. It was ${health.cause_detail}.`
                : "The search index needs attention. It was built with a different search model than the one now in use.",
              action: "Restart DataConnect.",
            }
          : {
              name: "Search index",
              status: "ok",
              sentence:
                inputs.embeddingWarmStatus?.reason === "intel_mac_unsupported"
                  ? "Search by meaning does not work on Macs with an Intel chip, so its index is not being updated."
                  : "Search by meaning is off because no search model is set up, so its index is not being updated.",
            }
      case "ok":
        break
    }
  }
  const unknownIndex = !health && inputs.vectorIndexKind !== null && inputs.vectorIndexState === null
  const rebuilding = !health && inputs.vectorIndexState === "building"
  return {
    name: "Search index",
    status: (inputs.vectorIndexState === "stale" && !health) || unknownIndex || rebuilding ? "warn" : "ok",
    sentence:
      inputs.vectorIndexState === "building"
        ? "The search index is being rebuilt. Search may miss recent records until it finishes."
        : inputs.vectorIndexState === "stale" && !health
          ? "DataConnect could not tell why search may be missing recent records."
          : noIndexYet
            ? "A search index has not been set up yet."
            : unknownIndex
              ? "DataConnect could not check the search index."
              : "No search-index problems were reported.",
    ...(unknownIndex ? { couldNotRun: true, unchecked: "the search index" } : {}),
    ...(rebuilding
      ? { action: "Check again.", href: "/server-checks" }
      : (inputs.vectorIndexState === "stale" && !health) || unknownIndex
        ? { action: "Restart DataConnect." }
        : {}),
  }
}

export function plainServerChecks(
  inputs: ServerInputs,
  address: string | null,
  probe: RefreshTokenProbe,
  desktop = false,
  language = DEFAULT_LANGUAGE
): PlainCheck[] {
  const expected = inputs.referenceOriginConfigured
  const mismatch =
    address &&
    expected &&
    address.replace(/\/$/, "") !== expected.replace(/\/$/, "")
  const warm = inputs.embeddingWarmStatus
  const unsupportedIntelMac = warm?.reason === "intel_mac_unsupported"
  const searchOff =
    unsupportedIntelMac ||
    !inputs.embeddingBackendConfigured ||
    warm?.mode === "lexical_only" ||
    (inputs.embeddingModelCachePresent === false &&
      inputs.embeddingDownloadAllowed === false)
  const searchUnchecked = !searchOff && !(inputs.embeddingBackendAvailable && inputs.embeddingModelCachePresent)
    && warm?.status !== "failed" && warm?.status !== "downloading" && warm?.status !== "not_started";
  // Search by meaning that could not be checked is neutral (info), not a pass and not amber: search by words still works.
  const searchStatus = searchUnchecked
      ? "info"
      : searchOff
      ? "ok"
      : inputs.embeddingBackendAvailable && inputs.embeddingModelCachePresent
        ? "ok"
        : warm?.status === "downloading" || warm?.status === "not_started"
          ? "info"
          : "warn" as const;
  return [
    {
      name: "Sign-in",
      ...(inputs.ownerSignInRequired === null
        ? { status: "warn" as const, sentence: "DataConnect could not check whether a sign-in is required.", couldNotRun: true, unchecked: "whether a sign-in is required" }
        : inputs.ownerSignInRequired
          ? { status: "ok" as const, sentence: "DataConnect asks people to sign in." }
          : {
              status: "error" as const,
              sentence: "DataConnect does not ask for a sign-in. Anyone who can open this address can open it.",
              action: "Choose a password",
              href: "/settings/password-and-sign-in",
            }),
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
    ...storageChecks(inputs, language),
    ...freeSpaceChecks(inputs),
    {
      name: "Search",
      status: searchStatus,
      ...(searchUnchecked ? { couldNotRun: true, unchecked: "search by meaning" } : {}),
      sentence: unsupportedIntelMac
        ? INTEL_MAC_SEARCH_SENTENCE
        : searchOff
          ? "Search by words works. Search by meaning is off."
          : inputs.embeddingBackendAvailable && inputs.embeddingModelCachePresent
            ? "Search by words and by meaning works."
            : warm?.status === "failed"
              ? "Search by meaning could not start. Search by words still works."
              : warm?.status === "downloading"
                ? "Search by meaning is getting ready. Search by words works."
                : warm?.status === "not_started"
                  ? "Search by meaning has not started yet. Search by words works."
                  : "Search by words works. DataConnect could not check search by meaning.",
      ...(searchStatus === "warn" ? { action: "Restart DataConnect." } : {}),
    },
    {
      id: BROWSER_REFRESH_CHECK_ID,
      ...(probe.state === "unreachable" ? { couldNotRun: true, unchecked: "whether apps can stay connected" } : {}),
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
        ? { action: "Check again.", href: "/server-checks" }
        : {}),
    },
  ]
}
export const CHECKING_DATACONNECT = "Checking DataConnect…";
export const EVERYTHING_WORKING = "Everything is working.";

export function checksHeadline(
  allRows: PlainCheck[],
  language = DEFAULT_LANGUAGE,
  { includeBrowserProbe = true, otherCheckStatus }: {
    includeBrowserProbe?: boolean
    otherCheckStatus?: "checking" | "complete" | "unavailable"
  } = {},
): string {
  const rows = includeBrowserProbe ? allRows : allRows.filter(row => row.id !== BROWSER_REFRESH_CHECK_ID)
  const blocked = rows.filter(row => row.status === "error").length
  const attention = rows.filter(row => row.status === "warn" && !row.couldNotRun).length
  const unrun = [
    ...rows.filter(row => row.couldNotRun).map(row => row.unchecked),
    ...(otherCheckStatus === "unavailable" ? ["remote access"] : []),
  ]
  // One or two are named; more are counted.
  const unavailableMessage = !unrun.length
    ? ""
    : unrun.length <= 2 && unrun.every(Boolean)
      ? `DataConnect could not check ${unrun.join(" or ")}.`
      : `${countWords(unrun.length, { one: "check", other: "checks" }, language)} could not run.`
  if (blocked) {
    const message = `DataConnect can’t work until ${countWords(blocked, { one: "thing is", other: "things are" }, language)} fixed.`
    return [message, unavailableMessage].filter(Boolean).join(" ")
  }
  if (attention) {
    const message = `${countWords(attention, { one: "check needs", other: "checks need" }, language)} attention.`
    return [message, unavailableMessage].filter(Boolean).join(" ")
  }
  if (unavailableMessage) {
    const restIsGood = otherCheckStatus !== "checking" && rows.every(row => row.couldNotRun || row.status === "ok")
    return restIsGood ? `${unavailableMessage} Everything else is working.` : unavailableMessage
  }
  if (otherCheckStatus === "checking" || rows.some(row => row.status === "unknown")) return CHECKING_DATACONNECT
  if (rows.some(row => row.status === "info"))
    return "No checks need action."
  return EVERYTHING_WORKING
}

/** The one word a check ends in. One still running, or whose part is still getting ready, ends in none. */
export function checkWord(row: PlainCheck): "Working" | "Needs a look" | "Not checked" | undefined {
  if (row.status === "unknown") return undefined
  if (row.couldNotRun) return "Not checked"
  if (row.status === "info") return undefined
  return row.status === "ok" ? "Working" : "Needs a look"
}

/**
 * The server-checks headline from the checks the server itself can answer.
 * Home reads it on the server, so the browser-side refresh-token probe that
 * Troubleshooting runs is left out rather than guessed: Home never claims that
 * check passed, and an unknown address still reads as checking.
 */
export function serverReadinessHeadline(inputs: ServerInputs, address: string | null, language = DEFAULT_LANGUAGE): string {
  const rows = plainServerChecks(inputs, address, { state: "loading" }, false, language)
  return checksHeadline(rows, language, { includeBrowserProbe: false })
}
export function buildServerPractice(state: string) {
  if (
    !["fine", "search-off", "attention", "blocked", "checking"].includes(state)
  )
    return null
  const inputs: ServerInputs = {
    databasePath: "",
    databaseBackend: "sqlite",
    diskHeadroom: [{ freeBytesOnDataFs: 20 * 1024 ** 3, totalBytesOnDataFs: 100 * 1024 ** 3, path: "/data", mountLabel: null, largestRelationBytes: null, largestRelationName: null }],
    embeddingBackendAvailable: true,
    embeddingBackendConfigured: state !== "search-off",
    embeddingDownloadAllowed: true,
    embeddingModelCachePresent: state !== "attention",
    ownerSignInRequired: state !== "blocked",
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
