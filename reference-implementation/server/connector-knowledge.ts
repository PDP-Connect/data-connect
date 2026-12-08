// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

type JsonRecord = Readonly<Record<string, unknown>>;
type Knowledge = {
  // What the connector is called when only its key is known and its manifest
  // names nothing. A declared display_name always wins.
  readonly display_name?: string;
  // Proposed manifest fields. Until schema/registry owners approve them, this
  // overlay is only a presentation projection, not input to manifest acceptance.
  readonly streams?: readonly { readonly name: string; readonly display: { readonly hide_from_owner_records: true } }[];
  readonly runtime_requirements?: {
    readonly supported_platforms?: readonly ["darwin"];
    readonly local_setup_instructions?: string;
  };
  readonly setup?: { readonly manual_or_upload: { readonly file_format_labels: Readonly<Record<string, string>> } };
};

const hidden = (...names: string[]) => names.map((name) => ({
  name, display: { hide_from_owner_records: true as const },
}));

// A value the manifest declares wins. Delete an entry here when the connector
// declares the same fact itself. `display_name` is an alias for key-only
// lookups; every shipped manifest already names itself, so it fills nothing today.
const CONNECTOR_KNOWLEDGE: Readonly<Record<string, Knowledge>> = Object.freeze({
  amazon: { display_name: "Amazon" },
  chatgpt: { display_name: "ChatGPT" },
  gmail: { display_name: "Gmail" },
  github: { display_name: "GitHub" },
  "google-maps": {
    display_name: "Google Maps",
    setup: { manual_or_upload: { file_format_labels: {
      legacy_records: "Timeline export", semantic_segments: "Timeline export", timeline_objects: "Timeline export",
    } } },
  },
  "google-maps-data-portability": { display_name: "Google Maps (Data Portability)" },
  "claude-code": { streams: hidden("attachments", "usage", "file_history", "debug_artifacts", "downloads", "logs") },
  codex: { streams: hidden("history", "memories") },
  imessage: { runtime_requirements: {
    supported_platforms: ["darwin"] as const,
    local_setup_instructions: "Run this on a physical Mac: iMessage reads ~/Library/Messages/chat.db, which exists only on macOS, so it cannot run on Linux, Windows or in a container. Give the terminal (or Node binary) that runs the command Full Disk Access: System Settings > Privacy & Security > Full Disk Access, enable your terminal app, then restart it. Without it, reading chat.db fails with a permissions error.",
  } },
  "apple-photos": { runtime_requirements: {
    supported_platforms: ["darwin"] as const,
    local_setup_instructions: "On the Mac with your Photos library, choose File > Export > Export Unmodified Originals and save the files in ~/.pdpp/imports/apple_photos/. Set APPLE_PHOTOS_EXPORT_DIR to use a different folder before running the command. The data source reads your export, not the library database.",
  } },
  "google-messages": { runtime_requirements: {
    local_setup_instructions: "Install the gmcli tool from github.com/johnlindquist/gmkit (AGPL-3.0; used as a separate program, never bundled) and put it on your PATH, or set GMCLI_BIN to its full path. Then run gmcli auth yourself, interactively, to pair with your Android phone by QR code; the data source cannot do this step. The phone must stay online for gmcli to sync, and pairing expires after about 14 days of inactivity (run gmcli auth again to re-pair).",
  } },
  strava: { setup: { manual_or_upload: { file_format_labels: {
    strava_account_export_csv: "Activity CSV", strava_account_export_zip: "Activity archive",
  } } } },
  whatsapp: { setup: { manual_or_upload: { file_format_labels: {
    whatsapp_chat_export: "Chat text file", whatsapp_chat_export_zip: "Chat archive",
  } } } },
  "apple-health": { setup: { manual_or_upload: { file_format_labels: {
    apple_health_export_xml: "Health data file", apple_health_export_zip: "Health data archive",
  } } } },
  "netflix-export": { setup: { manual_or_upload: { file_format_labels: {
    viewing_activity_csv: "Viewing history CSV", viewing_activity_zip: "Viewing history archive",
  } } } },
});

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function fill(base: JsonRecord, defaults: JsonRecord): JsonRecord {
  const entries = Object.entries(defaults).filter(([key]) => !Object.hasOwn(base, key));
  return entries.length ? { ...base, ...Object.fromEntries(entries.map(([key, value]) => [key, structuredClone(value)])) } : base;
}

function fillChild(base: JsonRecord, key: string, defaults: JsonRecord): JsonRecord {
  if (!Object.hasOwn(base, key)) return { ...base, [key]: structuredClone(defaults) };
  const child = record(base[key]);
  if (!child) return base;
  const next = fill(child, defaults);
  return next === child ? base : { ...base, [key]: next };
}

/**
 * Project optional presentation metadata after an already-verified manifest
 * is loaded. Never hash, register, validate, or authorize against this copy.
 * Do not manufacture a stream, setup modality, id, or version.
 */
export function withConnectorKnowledge<T extends object>(input: T): T {
  const manifest = input as unknown as JsonRecord;
  const key = manifest.connector_key;
  if (typeof key !== "string" || !Object.hasOwn(CONNECTOR_KNOWLEDGE, key)) return input;
  const knowledge = CONNECTOR_KNOWLEDGE[key];
  if (!knowledge) return input;
  let result = manifest;
  if (knowledge.display_name && !hasText(manifest.display_name)) {
    result = { ...result, display_name: knowledge.display_name };
  }
  if (knowledge.runtime_requirements) {
    result = fillChild(result, "runtime_requirements", knowledge.runtime_requirements);
  }
  if (knowledge.streams && Array.isArray(manifest.streams)) {
    const knownStreams = new Map(knowledge.streams.map((stream) => [stream.name, stream.display]));
    const streams = manifest.streams.map((value) => {
      const stream = record(value);
      const defaults = typeof stream?.name === "string" ? knownStreams.get(stream.name) : undefined;
      return stream && defaults ? fillChild(stream, "display", defaults) : value;
    });
    if (streams.some((value, index) => value !== (manifest.streams as unknown[])[index])) {
      result = { ...result, streams };
    }
  }
  const labels = knowledge.setup?.manual_or_upload.file_format_labels;
  const setup = record(manifest.setup);
  const upload = record(setup?.manual_or_upload);
  if (labels && setup && upload) {
    const next = fillChild(upload, "file_format_labels", labels);
    if (next !== upload) result = { ...result, setup: { ...setup, manual_or_upload: next } };
  }
  return result === manifest ? input : (result as unknown as T);
}
