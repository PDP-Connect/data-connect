// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Developer-local Collection Profile sources.
 *
 * This store is deliberately separate from connector-installs. A local
 * directory is useful for development, but it has no OCI signature or
 * registry identity. The record therefore carries hashes for drift
 * detection, not authenticity, and is never returned as a verified install.
 */
import { createHash } from "node:crypto"
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  type Stats,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { findDuplicateJsonKeys } from "../../runtime/connector-binding-grammar.mjs"
import { canonicalConnectorKey } from "../connector-key.ts"
import {
  projectLocalConnectorArtifactForManifestValidation,
  validateConnectorManifest,
} from "../connector-manifest-validation.ts"

const MANIFEST_PATH = "profile/collection-profile.json"
const ENTRYPOINT_PATH = "dist/collection-profile.mjs"
const PROVENANCE_PATH = "provenance.json"
const MAX_PROFILE_BYTES = 1024 * 1024
const CONNECTOR_KEY = /^[a-z0-9][a-z0-9._-]*$/

export interface LocalConnectorSourceRecord {
  readonly connectorId: string
  readonly connectorKey: string
  readonly displayName: string
  readonly entrypointPath: typeof ENTRYPOINT_PATH
  readonly entrypointSha256: string
  readonly manifest: Record<string, unknown>
  readonly manifestPath: typeof MANIFEST_PATH
  readonly manifestSha256: string
  readonly provenancePath?: typeof PROVENANCE_PATH
  readonly provenanceSha256?: string
  readonly root: string
  readonly selected: boolean
  readonly sourceId: string
  readonly trust: "developer-local-unsigned"
  readonly updatedAt: string
  readonly version: string
}

interface LocalSourceState {
  readonly selectedByConnectorKey: Record<string, string | null>
  readonly sources: Record<string, LocalConnectorSourceRecord>
}

export interface LocalConnectorSourceStore {
  add: (sourcePath: string) => Promise<LocalConnectorSourceRecord>
  getSelectedForConnector: (
    connectorId: string
  ) => Promise<LocalConnectorSourceRecord | null>
  list: () => Promise<readonly LocalConnectorSourceRecord[]>
  remove: (sourceId: string) => Promise<void>
  reload: (sourceId: string) => Promise<LocalConnectorSourceRecord>
  select: (connectorKey: string, sourceId: string | null) => Promise<void>
}

export type LocalConnectorSourceInspection =
  | { readonly status: "none" }
  | {
      readonly path: string
      readonly record: LocalConnectorSourceRecord
      readonly source: LocalRunSource
      readonly status: "active"
    }
  | { readonly reason: string; readonly status: "invalid" }

export interface LocalRunSource {
  readonly connector_key: string
  readonly connector_id: string
  readonly kind: "connector"
  readonly source_id: string
  readonly source_kind: "developer_local"
}

/**
 * An error whose message this module wrote and is safe to show: it names a stage and, for a native failure, one code
 * from a fixed list. Nothing the operating system or the caller supplied (a path, a raw message) is in it. Anything
 * else thrown inside this boundary is shown only as a generic failure.
 */
export class LocalSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LocalSourceError"
  }
}

const KNOWN_FILESYSTEM_CODES: ReadonlySet<string> = new Set([
  "EACCES",
  "EBUSY",
  "EIO",
  "ELOOP",
  "EMFILE",
  "ENAMETOOLONG",
  "ENFILE",
  "ENOENT",
  "ENOTDIR",
  "EPERM",
])

/** Run a native filesystem call; a native failure becomes a stage plus an allow-listed code, with no cause attached. */
function nativeCall<T>(stage: string, call: () => T): T {
  try {
    return call()
  } catch (error) {
    if (error instanceof LocalSourceError) {
      throw error
    }
    const code = (error as NodeJS.ErrnoException | null)?.code
    const known = typeof code === "string" && KNOWN_FILESYSTEM_CODES.has(code)
    // biome-ignore lint/style/useErrorCause: the native error carries the configured path; it must not travel outward.
    throw new LocalSourceError(`${stage} could not be read (${known ? code : "unknown"}).`)
  }
}

function sha256(path: string, stage = "Collection Profile file"): string {
  return `sha256:${createHash("sha256").update(nativeCall(stage, () => readFileSync(path))).digest("hex")}`
}

function assertRecord(
  value: unknown,
  label: string
): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LocalSourceError(`${label} must be an object.`)
  }
}

/** A regular file inside the source root, with the identity it had when checked. */
export interface ConfinedFile {
  readonly label: string
  readonly path: string
  readonly stat: Pick<Stats, "dev" | "ino">
}

function confinedFile(
  root: string,
  relativePath: string,
  label: string
): string {
  return checkConfinedFile(root, relativePath, label).path
}

export function checkConfinedFile(
  root: string,
  relativePath: string,
  label: string
): ConfinedFile {
  const candidate = resolve(root, relativePath)
  if (
    relative(root, candidate).startsWith(`..${sep}`) ||
    isAbsolute(relative(root, candidate))
  ) {
    throw new LocalSourceError(`${label} must stay within the local source root.`)
  }
  const realRoot = nativeCall(label, () => realpathSync(root))
  const resolved = nativeCall(label, () => realpathSync(candidate))
  if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${sep}`)) {
    throw new LocalSourceError(`${label} escapes the local source root.`)
  }
  const stat = nativeCall(label, () => lstatSync(resolved))
  if (!stat.isFile()) {
    throw new LocalSourceError(`${label} must resolve to a file.`)
  }
  return { label, path: resolved, stat }
}

/**
 * Reads at most `limit + 1` bytes from one descriptor, which must be the
 * regular file that passed confinement. A file or parent directory replaced
 * after the check opens another inode and is refused. Content beyond the
 * limit is refused without reading past `limit + 1` bytes.
 */
export function readConfinedFile(
  file: ConfinedFile,
  limit: number,
  refusal = `${file.label} exceeds the ${limit} byte limit.`
): Buffer {
  // A substituted FIFO must reach the regular-file check without blocking.
  const fd = nativeCall(file.label, () =>
    openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  )
  try {
    const opened = nativeCall(file.label, () => fstatSync(fd))
    if (
      !opened.isFile() ||
      opened.dev !== file.stat.dev ||
      opened.ino !== file.stat.ino
    ) {
      throw new LocalSourceError(`${file.label} changed while it was being read.`)
    }
    if (opened.size > limit) throw new LocalSourceError(refusal)
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    while (length < buffer.length) {
      const n = nativeCall(file.label, () => readSync(fd, buffer, length, buffer.length - length, null))
      if (n === 0) break
      length += n
    }
    if (length > limit) throw new LocalSourceError(refusal)
    return buffer.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

function canonicalRoot(sourcePath: string): string {
  if (!sourcePath.trim() || !isAbsolute(sourcePath)) {
    throw new LocalSourceError(
      "Local connector source path must be an absolute directory path."
    )
  }
  const root = nativeCall("Local connector source path", () => realpathSync(sourcePath))
  if (!nativeCall("Local connector source path", () => lstatSync(root)).isDirectory()) {
    throw new LocalSourceError("Local connector source path must be a directory.")
  }
  return root
}

type LocalManifestJson =
  | { readonly kind: "parsed"; readonly value: unknown }
  | { readonly kind: "invalid_json" }
  | { readonly kind: "duplicate_key" }

/** Parser failures stay inside this boundary because their messages can contain file contents. */
function decodeLocalManifestJson(text: string): LocalManifestJson {
  try {
    if (findDuplicateJsonKeys(text).length > 0) {
      return { kind: "duplicate_key" }
    }
    return { kind: "parsed", value: JSON.parse(text) }
  } catch {
    return { kind: "invalid_json" }
  }
}

function readManifest(root: string): {
  readonly connectorId: string
  readonly connectorKey: string
  readonly displayName: string
  readonly manifest: Record<string, unknown>
  readonly manifestSha256: string
  readonly version: string
} {
  // Parse and hash the bytes of one bounded read, so the recorded digest is
  // of the parsed bytes.
  const bytes = readConfinedFile(
    checkConfinedFile(root, MANIFEST_PATH, "Collection Profile manifest"),
    MAX_PROFILE_BYTES,
    "Collection Profile manifest exceeds the 1 MiB limit."
  )
  const decoded = decodeLocalManifestJson(bytes.toString("utf8"))
  if (decoded.kind === "invalid_json") {
    throw new LocalSourceError("Collection Profile manifest is invalid JSON.")
  }
  if (decoded.kind === "duplicate_key") {
    throw new LocalSourceError("Collection Profile manifest contains duplicate JSON object keys.")
  }
  const parsed = decoded.value
  assertRecord(parsed, "Collection Profile manifest")
  const connectorId = parsed.connector_id
  const connectorKey = parsed.connector_key
  const version = parsed.version
  if (
    typeof connectorId !== "string" ||
    !connectorId.startsWith("https://") ||
    typeof connectorKey !== "string" ||
    !CONNECTOR_KEY.test(connectorKey) ||
    typeof version !== "string" ||
    !version.trim()
  ) {
    throw new LocalSourceError(
      "Collection Profile manifest must declare a valid connector_id, connector_key, and version."
    )
  }
  validateConnectorManifest(projectLocalConnectorArtifactForManifestValidation(parsed))
  const streams = parsed.streams
  if (!Array.isArray(streams) || streams.length === 0) {
    throw new LocalSourceError(
      "Collection Profile manifest must declare at least one stream."
    )
  }
  return {
    connectorId,
    connectorKey,
    displayName:
      typeof parsed.display_name === "string" && parsed.display_name.trim()
        ? parsed.display_name.trim()
        : connectorKey,
    manifest: parsed,
    manifestSha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    version: version.trim(),
  }
}

function sourceIdFor(root: string): string {
  return `local_${createHash("sha256").update(root).digest("hex").slice(0, 24)}`
}

function buildRecord(
  root: string,
  selected: boolean
): LocalConnectorSourceRecord {
  const profile = readManifest(root)
  const entrypointFile = confinedFile(
    root,
    ENTRYPOINT_PATH,
    "Collection Profile entrypoint"
  )
  let provenancePath: typeof PROVENANCE_PATH | undefined
  let provenanceSha256: string | undefined
  try {
    const provenanceFile = confinedFile(
      root,
      PROVENANCE_PATH,
      "Collection Profile provenance"
    )
    provenancePath = PROVENANCE_PATH
    provenanceSha256 = sha256(provenanceFile)
  } catch (error) {
    if (existsSync(join(root, PROVENANCE_PATH))) {
      throw error
    }
  }
  return {
    connectorId: profile.connectorId,
    connectorKey: profile.connectorKey,
    displayName: profile.displayName,
    entrypointPath: ENTRYPOINT_PATH,
    entrypointSha256: sha256(entrypointFile),
    manifest: profile.manifest,
    manifestPath: MANIFEST_PATH,
    manifestSha256: profile.manifestSha256,
    ...(provenancePath && provenanceSha256 ? { provenancePath, provenanceSha256 } : {}),
    root,
    selected,
    sourceId: sourceIdFor(root),
    trust: "developer-local-unsigned",
    updatedAt: new Date().toISOString(),
    version: profile.version,
  }
}

const STATE_FILE = "connector-local-sources.json"

function normalizeState(value: unknown): LocalSourceState {
  const refuse = (check: string): never => {
    throw new LocalSourceError(
      `Developer local connector source state ${STATE_FILE} is invalid: ${check}.`
    )
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return refuse("the file must hold a JSON object")
  }
  const record = value as Record<string, unknown>
  const sources = record.sources
  const selected = record.selectedByConnectorKey
  if (!sources || typeof sources !== "object" || Array.isArray(sources)) {
    return refuse('"sources" must be an object keyed by source id')
  }
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) {
    return refuse('"selectedByConnectorKey" must be an object keyed by connector key')
  }
  return {
    selectedByConnectorKey: { ...(selected as Record<string, string | null>) },
    sources: { ...(sources as Record<string, LocalConnectorSourceRecord>) },
  }
}

function emptyState(): LocalSourceState {
  return { selectedByConnectorKey: {}, sources: {} }
}

function selectedSourceId(
  state: LocalSourceState,
  connectorId: string
): string | null {
  const canonical = canonicalConnectorKey(connectorId)
  const directKey = state.selectedByConnectorKey[connectorId]
  if (directKey) {
    return directKey
  }
  if (canonical && state.selectedByConnectorKey[canonical]) {
    return state.selectedByConnectorKey[canonical]
  }
  return (
    Object.values(state.sources).find(
      source =>
        source.connectorId === connectorId &&
        state.selectedByConnectorKey[source.connectorKey] === source.sourceId
    )?.sourceId ?? null
  )
}

export function createFileLocalConnectorSourceStore(
  dataDir = process.env.PDPP_DATA_DIR || join(process.cwd(), "data")
): LocalConnectorSourceStore {
  const statePath = join(dataDir, STATE_FILE)
  const read = (): LocalSourceState => {
    if (!existsSync(statePath)) {
      return emptyState()
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(statePath, "utf8"))
    } catch (error) {
      if (error instanceof SyntaxError) {
        // The parse error can quote the text around the fault, and the file is hand-editable. Only the position
        // is kept, and the error itself is not attached as the cause.
        const position = /position (\d+)/.exec(error.message)?.[1]
        throw new LocalSourceError(
          `Developer local connector source state ${STATE_FILE} is invalid: the file is not valid JSON${
            position ? ` (fault at position ${position})` : ""
          }.`
        )
      }
      throw error
    }
    return normalizeState(parsed)
  }
  const write = (state: LocalSourceState): void => {
    mkdirSync(dataDir, { recursive: true })
    const temp = `${statePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, statePath)
  }
  const records = (
    state: LocalSourceState
  ): readonly LocalConnectorSourceRecord[] =>
    Object.values(state.sources)
      .map(record => ({
        ...record,
        selected:
          state.selectedByConnectorKey[record.connectorKey] === record.sourceId,
      }))
      .sort(
        (a, b) =>
          a.connectorKey.localeCompare(b.connectorKey) ||
          a.root.localeCompare(b.root)
      )
  return {
    async add(sourcePath) {
      const root = canonicalRoot(sourcePath.trim())
      const state = read()
      const sourceId = sourceIdFor(root)
      const existing = state.sources[sourceId]
      const record = buildRecord(
        root,
        state.selectedByConnectorKey[existing?.connectorKey ?? ""] === sourceId
      )
      if (existing && record.connectorKey !== existing.connectorKey) {
        throw new LocalSourceError(
          "Added Collection Profile changed connector identity."
        )
      }
      write({
        selectedByConnectorKey: { ...state.selectedByConnectorKey },
        sources: { ...state.sources, [sourceId]: record },
      })
      return record
    },
    async getSelectedForConnector(connectorId) {
      const state = read()
      const sourceId = selectedSourceId(state, connectorId)
      const record = sourceId ? state.sources[sourceId] : undefined
      if (!record || record.sourceId !== sourceId) return null
      // State written before add() checked identity can select a record whose
      // profile changed connector key. Never hand that profile to this connector.
      const requestedKey = canonicalConnectorKey(connectorId)
      return record.connectorId === connectorId ||
        record.connectorKey === connectorId ||
        record.connectorKey === requestedKey
        ? record
        : null
    },
    async list() {
      return records(read())
    },
    async remove(sourceId) {
      const state = read()
      const record = state.sources[sourceId]
      if (!record) {
        throw new LocalSourceError("Developer local connector source was not found.")
      }
      const sources = { ...state.sources }
      delete sources[sourceId]
      const selectedByConnectorKey = { ...state.selectedByConnectorKey }
      if (selectedByConnectorKey[record.connectorKey] === sourceId) {
        selectedByConnectorKey[record.connectorKey] = null
      }
      write({ selectedByConnectorKey, sources })
    },
    async reload(sourceId) {
      const state = read()
      const existing = state.sources[sourceId]
      if (!existing) {
        throw new LocalSourceError("Developer local connector source was not found.")
      }
      const root = canonicalRoot(existing.root)
      const selected =
        state.selectedByConnectorKey[existing.connectorKey] === sourceId
      const record = buildRecord(root, selected)
      if (record.connectorKey !== existing.connectorKey) {
        throw new LocalSourceError(
          "Reloaded Collection Profile changed connector identity."
        )
      }
      write({
        selectedByConnectorKey: { ...state.selectedByConnectorKey },
        sources: { ...state.sources, [sourceId]: record },
      })
      return record
    },
    async select(connectorKey, sourceId) {
      const state = read()
      const normalizedKey =
        canonicalConnectorKey(connectorKey) ?? connectorKey.trim()
      if (!CONNECTOR_KEY.test(normalizedKey)) {
        throw new LocalSourceError("Connector key is invalid.")
      }
      if (sourceId !== null) {
        const source = state.sources[sourceId]
        if (!source || source.connectorKey !== normalizedKey) {
          throw new LocalSourceError(
            "Developer local connector source does not belong to this connector."
          )
        }
      }
      write({
        selectedByConnectorKey: {
          ...state.selectedByConnectorKey,
          [normalizedKey]: sourceId,
        },
        sources: { ...state.sources },
      })
    },
  }
}

export function inspectActiveLocalConnectorSource(
  store: LocalConnectorSourceStore,
  connectorId: string
): Promise<LocalConnectorSourceInspection> {
  return store.getSelectedForConnector(connectorId).then(record => {
    if (!record) {
      return { status: "none" } as const
    }
    try {
      const root = canonicalRoot(record.root)
      const manifestFile = confinedFile(
        root,
        record.manifestPath,
        "Collection Profile manifest"
      )
      const entrypointFile = confinedFile(
        root,
        record.entrypointPath,
        "Collection Profile entrypoint"
      )
      if (
        sha256(manifestFile) !== record.manifestSha256 ||
        sha256(entrypointFile) !== record.entrypointSha256
      ) {
        return {
          reason: "Local Collection Profile changed since it was loaded.",
          status: "invalid",
        } as const
      }
      if (record.provenancePath) {
        const provenanceFile = confinedFile(
          root,
          record.provenancePath,
          "Collection Profile provenance"
        )
        if (sha256(provenanceFile) !== record.provenanceSha256) {
          return {
            reason:
              "Local Collection Profile provenance changed since it was loaded.",
            status: "invalid",
          } as const
        }
      }
      const current = readManifest(root)
      if (
        current.connectorId !== record.connectorId ||
        current.connectorKey !== record.connectorKey ||
        current.version !== record.version
      ) {
        return {
          reason:
            "Local Collection Profile identity changed since it was loaded.",
          status: "invalid",
        } as const
      }
      return {
        path: entrypointFile,
        record,
        source: {
          connector_id: record.connectorId,
          connector_key: record.connectorKey,
          kind: "connector",
          source_id: record.sourceId,
          source_kind: "developer_local",
        },
        status: "active",
      } as const
    } catch (error) {
      return {
        reason:
          error instanceof LocalSourceError
            ? error.message
            : "Local Collection Profile could not be checked.",
        status: "invalid",
      } as const
    }
  })
}
