// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Words on the "Connect <Name>" pages (design "Page 2"). Kept in one file so
 * the design file and the screen can be compared line by line.
 */

import type { ConnectorReadinessReason } from "../../lib/connector-readiness-contract.ts";
import { type DataHome, dataHomePhrase } from "./data-home.ts";

export const connectHeading = (name: string): string => `Connect ${name}`;

export const installFailureCopy = {
  diskSpace: "There isn’t enough disk space to install this data source.",
  download: "DataConnect couldn’t reach the download. Check your internet connection and try again.",
  releaseChanged: "The release changed. Try again to use the newest version.",
} as const;

export const gettingReadyCopy = {
  add: (name: string) => `Add ${name}`,
  installingNext: "The first time this can take up to a minute. The form opens by itself when it is ready.",
  needsAdding: (name: string) => `DataConnect needs to add ${name} before you can connect it. This takes a moment.`,
  installing: (name: string) => `Adding ${name}…`,
  checking: (name: string) => `Checking that ${name} is ready…`,
  failure: {
    "download-failed": (name: string) => `Couldn't download support for ${name}.`,
    "install-failed": (name: string) => `Couldn't install support for ${name}.`,
    "disk-space": () => installFailureCopy.diskSpace,
    "release-changed": () => installFailureCopy.releaseChanged,
    unconfirmed: (name: string) => `DataConnect hasn't confirmed ${name} is ready.`,
  },
  stillUnconfirmed: "It may still be getting ready. Check again in a moment.",
  retry: "Try again",
  checkAgain: "Check again",
  whatWentWrong: "What went wrong",
} as const;

export const signInCopy = {
  lead: (name: string) =>
    `If ${name} asks you to sign in or enter a code, do it in the browser.`,
  storage: (name: string, home: DataHome) =>
    `DataConnect saves your password encrypted ${home === "desktop" ? "on the computer running DataConnect" : dataHomePhrase(home)} so it can sign in to ${name} again.`,
  detailsStep: "Enter your sign-in details",
  signInStep: (name: string) => `Sign in to ${name}`,
  saveSignIn: "Save my sign-in so DataConnect can sign in again without me",
  button: connectHeading,
} as const;

export const keyCopy = {
  picker: "Enter a key",
  lead: (name: string) => `${name} gives you a key that lets DataConnect read your data.`,
  whereToFind: "Where to find it",
  storage: (name: string, home: DataHome) =>
    `Your key is stored encrypted ${dataHomePhrase(home)}. It is sent only to ${name}.`,
  storageNotReady: "This server is not set up to store sign-in keys yet.",
  storageNotReadyNext: "Whoever runs this server needs to turn it on.",
  getKey: "Get your key",
  pasteKey: "Paste it here",
  button: connectHeading,
} as const;

export const savedSignInCopy = {
  help: "Sign-in help",
  picker: signInCopy.detailsStep,
  storage: (name: string, home: DataHome) =>
    `Your sign-in details are stored encrypted ${dataHomePhrase(home)}. They are sent only to ${name}.`,
  storageNotReady: "This server is not set up to store sign-in details yet.",
} as const;

export const fileCopy = {
  lead: (name: string) => `DataConnect does not sign in to ${name}. You download an export from ${name} and give the file to DataConnect.`,
  exportStep: "Export your data",
  chooseStep: "Choose the file",
  button: "Import",
  checkFirst: "Check the file first",
  alreadyImported: "This export was already imported.",
  nothingNew: "Nothing new was added.",
  failed: "The file could not be imported.",
  unknownError: "Try again. If the problem continues, choose another export.",
  addTo: (existingName: string) => `Add to ${existingName}`,
  separate: "Keep as a separate data source",
} as const;

/** Only authored sentences reach the form. Service messages can include paths or file contents. */
export function fileRejectionCopy(code: string | undefined, name: string, fallback: string = fileCopy.unknownError): string {
  switch (code) {
    case "import_file_unsupported": return `This file doesn’t match the format of a supported export from ${name}.`;
    case "import_file_empty": return "No records were found in this file. Choose a different export.";
    case "import_file_required": return "The file is empty. Choose a file that contains your export.";
    case "import_file_name_rejected": return "Choose a file with one of the names or file types listed above.";
    case "import_file_too_large": return "This file is too large to upload. Choose a smaller export.";
    case "import_file_duplicate": return "This export was already uploaded. Choose a different export.";
    case "manual_upload_artifact_not_found": return "DataConnect could not find the uploaded file. Choose it again.";
    case "import_file_stale": return "This export contains no newer records. Choose a more recent export.";
    case "import_file_ambiguous_date_order": return "The dates in this file could be read in two ways. Try downloading a new export.";
    case "connector_instance_not_found":
    case "connector_instance_connector_mismatch":
    case "connector_instance_inactive":
    case "manual_upload_connection_required":
      return "This file can’t be added to the selected data source. Choose another data source or start a new one.";
    case "manual_upload_unsupported": return `This server can’t import files from ${name}.`;
    default: return fallback;
  }
}

export function fileFormatCopy(format: string | null | undefined, name: string): string {
  switch (format) {
    case "strava_account_export_csv": return "Activity CSV";
    case "strava_account_export_zip": return "Activity archive";
    case "whatsapp_chat_export": return "Chat text file";
    case "whatsapp_chat_export_zip": return "Chat archive";
    case "legacy_records":
    case "semantic_segments":
    case "timeline_objects": return "Timeline export";
    case "apple_health_export_xml": return "Health data file";
    case "apple_health_export_zip": return "Health data archive";
    case "viewing_activity_csv": return "Viewing history CSV";
    case "viewing_activity_zip": return "Viewing history archive";
    default: return `${name} export`;
  }
}

export const programCopy = {
  preparing: "Preparing setup…",
  terminal: "Run this command in a terminal on the computer that has the data.",
  localTerminal: "Run this command in a terminal on this computer.",
  localSetup: "Set up on this computer",
  sameNetwork: "This works only if the other computer is on the same network as this one.",
  otherNetworks: "For other networks, open",
  enrollmentLifetime: (minutes: number) => `This command works once and for ${minutes} minutes.`,
  copySetup: "Copy setup command",
  copySetupFailed: "Couldn’t copy the command. Open DataConnect in a browser that allows copying and try again.",
  remoteAccess: "Remote access",
  remoteRequired: "Other computers can’t use this address. To set up on another computer, open",
  waitingForSync: "Waiting for the first sync…",
  synced: (name: string) => `${name} synced.`,
  startStep: "Then start syncing in the same terminal:",
  copySync: "Copy sync command",
  copied: "Copied",
  copyFailed: "Couldn’t copy. Use the sync command shown in your terminal.",
  needsNode: "The command requires Node.js.",
  waiting: "Waiting for it to check in…",
  checkedIn: (name: string) => `${name} checked in.`,
  seeData: "See your data",
} as const;

export interface SetupLink {
  readonly href: string;
  readonly label: string;
}

export interface AddSourceBlock {
  readonly autoCheck?: true;
  readonly message: string;
  readonly links: readonly SetupLink[];
  readonly checkAgain: boolean;
  readonly settings?: readonly string[];
}

export type AddSourceBlockKind =
  | "provider-settings"
  | "key-storage"
  | "sign-in-storage"
  | "browser-host"
  | "host"
  | "testing"
  | "unsupported"
  | "unsupported-browser"
  | "unsupported-import"
  | "verification"
  | "unchecked";

export function keyStorageSettings(settings: readonly string[]): string {
  return `Settings: ${settings.join(" or ")}.`;
}

export const keyStorageSetupGuide = "https://github.com/PDP-Connect/data-connect/blob/main/deploy/docker/README.md";

const chooseAnother = { href: "/data-sources/add", label: "Choose another service" } as const;

/** The catalog's parenthetical qualifier distinguishes rows and has no place in prose. */
export function sentenceName(name: string): string {
  return name.replace(/\s*\(browser session\)\s*$/i, "");
}

export function addSourceBlockCopy(fullName: string, kind: AddSourceBlockKind, settings?: readonly string[]): AddSourceBlock {
  const name = sentenceName(fullName);
  switch (kind) {
    case "provider-settings":
      return {
        checkAgain: true,
        links: [{ href: "/server-checks/sign-in-apps-for-data-sources", label: "Open sign-in settings" }],
        message: `Sign-in for ${name} needs to be set up on this server.`,
      };
    case "key-storage":
    case "sign-in-storage":
      return {
        checkAgain: true,
        links: [{ href: keyStorageSetupGuide, label: "Open setup guide" }],
        message: kind === "key-storage" ? keyCopy.storageNotReady : savedSignInCopy.storageNotReady,
        settings,
      };
    case "browser-host":
      return { checkAgain: false, links: [chooseAnother], message: `This server can't open the browser ${name} needs.` };
    case "host":
      return { checkAgain: false, links: [chooseAnother], message: `This server can't run ${name} here.` };
    case "testing":
      return { checkAgain: false, links: [chooseAnother], message: `${name} is still in testing here.` };
    case "unsupported-browser":
      return { checkAgain: false, links: [chooseAnother], message: `This version of DataConnect can't set up browser sign-in for ${name}.` };
    case "unsupported-import":
      return { checkAgain: false, links: [chooseAnother], message: `This version of DataConnect can't import files from ${name}.` };
    case "unsupported":
      return { checkAgain: false, links: [chooseAnother], message: `This version of DataConnect can't add ${name}.` };
    case "verification":
      return {
        checkAgain: true,
        links: [{ href: "/settings/data-source-updates", label: "Data source updates" }],
        message: `DataConnect couldn't verify the installed files for ${name}.`,
      };
    case "unchecked":
      return { checkAgain: true, links: [], message: `Couldn't check whether ${name} can be added.` };
  }
}

/** The same browser readiness reason is used on the sign-in route and during source selection. */
export function browserSetupBlock(name: string, reason: ConnectorReadinessReason | null): AddSourceBlock {
  switch (reason) {
    case "host_requirement_unmet": return addSourceBlockCopy(name, "browser-host");
    case "artifact_invalid": return addSourceBlockCopy(name, "verification");
    case "not_implemented":
    case "not_published": return addSourceBlockCopy(name, "unsupported-browser");
    case "catalog_loading":
      return { autoCheck: true, checkAgain: true, links: [], message: `Checking whether ${sentenceName(name)} can be added…` };
    case "catalog_unavailable":
    case "inspection_unavailable":
    case "not_browser_bound":
    case "not_installed":
    case "runnable":
    case null:
      return addSourceBlockCopy(name, "unchecked");
    default: {
      // biome-ignore lint/suspicious/noUnusedExpressions: Keep the compile-time check and tolerate newer wire reasons.
      reason satisfies never;
      return addSourceBlockCopy(name, "unchecked");
    }
  }
}

export const accountCopy = {
  nameLabel: "Name for this account",
  /** e.g. "Amazon, work" */
  namePlaceholder: (name: string) => `${name}, work`,
  already: "You already have",
  addsAnother: "This adds another account.",
} as const;

export function newServiceNote(name: string): string {
  return `${name} is new here. It works in our tests, but it has not been tried with many accounts yet.`;
}

/** True for the tiers the design calls new: development and preview. */
export function isNewService(tier: string | null | undefined): boolean {
  return tier === "development" || tier === "preview";
}

/** "Accepted: .zip, .xml, up to 8 GB each." */
export function acceptedFilesLine(extensions: readonly string[], names: readonly string[], maxBytes: number | null | undefined): string {
  const accepted = [...names, ...extensions].join(", ");
  const size = maxBytes ? `, up to ${formatBytes(maxBytes)} each` : "";
  return `Accepted: ${accepted || "the file the service exports"}${size}.`;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    unit = next;
    if (value < 1024 || next === "GB") break;
    value /= 1024;
  }
  const rounded = value >= 10 || unit === "B" ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${unit}`;
}
