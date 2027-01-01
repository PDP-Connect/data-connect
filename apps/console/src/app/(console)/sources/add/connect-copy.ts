// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Words on the "Connect <Name>" pages (design "Page 2"). Kept in one file so
 * the design file and the screen can be compared line by line.
 */

import { dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import { adminName } from "pdpp-reference-implementation/forgot-password-words";
import type { ConnectorReadinessReason } from "../../lib/connector-readiness-contract.ts";
import { declaresKey } from "../../lib/credential-setup-kind.ts";
import { type DataHome, dataHomePhrase } from "./data-home.ts";

/** Who is reading a page that tells a person whom to ask. */
export type AskReader = "member" | "admin" | "unknown";

/**
 * The one sentence that tells a person whom to ask, decided by who is reading:
 * a member is told to ask an admin, an admin reads no such sentence, and only a
 * page that cannot know who is reading says to ask whoever else runs the server.
 */
export function askSentence(reader: AskReader): string {
  switch (reader) {
    case "member": return `Ask ${adminName()}.`;
    case "admin": return "";
    case "unknown": return "If someone else runs this server, ask them.";
  }
}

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
    "download-failed": (name: string) => `Couldn’t download support for ${name}.`,
    "download-refused": (name: string) => `Couldn’t download support for ${name}.`,
    "install-failed": (name: string) => `Couldn’t install support for ${name}.`,
    "disk-space": () => installFailureCopy.diskSpace,
    "release-changed": () => installFailureCopy.releaseChanged,
    unconfirmed: (name: string) => `DataConnect hasn’t confirmed ${name} is ready.`,
  },
  stillUnconfirmed: "It may still be getting ready. Check again in a moment.",
  retry: "Try again",
  checkAgain: "Check again",
  whatWentWrong: "What went wrong",
} as const;

export const signInCopy = {
  lead: (name: string) =>
    `Press the button. ${name}’s own sign-in page opens here, inside DataConnect. Sign in there, not in another browser.`,
  /** The step before already took the sign-in details, so the service's page needs the person only now and then. */
  leadAfterPassword: (name: string) =>
    `Press the button. If ${name} asks you to sign in or enter a code, its page opens here, inside DataConnect.`,
  storage: (name: string, home: DataHome) =>
    `DataConnect saves your password encrypted ${home === "desktop" ? "on the computer running DataConnect" : dataHomePhrase(home)} so it can sign in to ${name} again.`,
  signInStep: (name: string) => `Sign in to ${name}`,
  saveSignIn: "Save my sign-in so DataConnect can sign in again without me",
  button: connectHeading,
} as const;

export const keyCopy = {
  picker: "Enter a key",
  lead: (name: string) => `${name} gives you a key that lets DataConnect read your data.`,
  storage: (name: string, home: DataHome) =>
    `Your key is stored encrypted ${dataHomePhrase(home)}. It is sent only to ${name}.`,
  storageNotReady: "This server is not set up to store sign-in keys yet.",
  storageNotReadyNext: askSentence("unknown"),
  getKey: "Get your key",
  pasteKey: "Paste it here",
  sameAccount: "Use a key for the account that this data source already copies. For another account, add a new data source.",
  button: connectHeading,
} as const;

export const savedSignInCopy = {
  picker: "Enter your sign-in details",
  sameAccount: "Use the account that this data source already copies. For another account, add a new data source.",
  storage: (name: string, home: DataHome) =>
    `Your sign-in details are stored encrypted ${dataHomePhrase(home)}. They are sent only to ${name}.`,
  storageNotReady: "This server is not set up to store sign-in details yet.",
} as const;

/** An optional extra a source can save. It is no sign-in and it is sent nowhere. */
export const extraCopy = {
  storage: "Stored encrypted on your server. Used only for this data source.",
  failed: "It could not be saved. Try again.",
  notSaved: "It could not be saved.",
  storageNotReady: "This server is not set up to store these values yet.",
  button: "Save",
} as const;

/**
 * The one name for how a data source is added, decided from the connector's own
 * declared credential kind: a declared key or token says so, even beside another
 * value; any other declared kind (or no declaration) is sign-in details. Every
 * page that names the way in calls this; no page keeps its own copy of the rule.
 */
export const addWayWords = (credentialKind: string | null | undefined): string =>
  credentialKind && declaresKey(credentialKind) ? keyCopy.picker : savedSignInCopy.picker;

export const fileCopy = {
  lead: (name: string) => `DataConnect does not sign in to ${name}. You download an export from ${name} and give the file to DataConnect.`,
  exportStep: "Export your data",
  chooseStep: "Choose the file",
  button: "Import",
  chooseFirst: "Choose a file first.",
  checkFirst: "Check the file first",
  checkAgain: "Check the file again",
  checkInterrupted: "The file check could not finish.",
  importInterrupted: "The import was interrupted.",
  importInterruptedNext: "Your file is still selected. Import it again.",
  checkInterruptedNext: "Your file is still selected. Check it again when the connection is back.",
  alreadyImported: "This export was already imported.",
  contentsNotChecked: (label: string) => `Expected: ${label}. DataConnect reads what is in the file when you import it.`,
  nothingNew: "Nothing new was added.",
  failed: "The file could not be imported.",
  unknownError: "Try again. If the problem continues, choose another export.",
  addTo: (existingName: string) => `Add to ${existingName}`,
  separate: "Keep as a separate data source",
} as const;

/** The file is not the kind the data source declares (by its name or type, or by what is inside it). */
export function isWrongFileKind(code: string | undefined): boolean {
  return code === "import_file_unsupported" || code === "import_file_name_rejected";
}

/** "This isn’t a Strava account export." The label is the data source's own declared upload label. */
export function notThisKindOfFile(label: string): string {
  return `This isn’t ${/^[aeiou]/i.test(label.trim()) ? "an" : "a"} ${label.trim()}.`;
}

export function youChoseFile(fileName: string): string {
  return `You chose: ${fileName}`;
}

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

export function uploadFileLabel(manifest: {
  setup?: { manual_or_upload?: { label?: string | null } | null } | null;
  source?: { display?: { name?: string | null } | null } | null;
  display_name?: string | null;
} | null | undefined, fallbackName: string): string {
  const name = dataSourceServiceName({ ...manifest, display_name: manifest?.display_name?.trim() || fallbackName }, null);
  return manifest?.setup?.manual_or_upload?.label?.trim() || `${name} export`;
}

/** Enrollment may have saved the binding ID or appended the service to the default device name. */
export function collectorDeviceName(name: string | null | undefined, serviceName?: string) {
  const defaultName = programCopy.defaultDeviceName;
  return name === "this-computer" || (serviceName && (name === `this-computer ${serviceName}` || name === `${defaultName} ${serviceName}`))
    ? defaultName
    : name;
}

export const programCopy = {
  defaultDeviceName: "This computer",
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

const chooseAnother = { href: "/data-sources/add", label: "Choose another data source" } as const;

/** Whoever is not an admin cannot change the server: they are told whom to ask, and shown no setup steps. */
export const askAnAdmin = askSentence("member");

/**
 * `youRunThisServer` is the server's own answer about the person asking; anything but a confirmed `true`
 * (a member, an unread answer) is treated as "does not run it". It changes only the words and the link shown.
 */
export function addSourceBlockCopy(name: string, kind: AddSourceBlockKind, settings?: readonly string[], youRunThisServer = false): AddSourceBlock {
  switch (kind) {
    case "provider-settings":
      return {
        checkAgain: true,
        links: [{ href: "/server-checks/sign-in-apps-for-data-sources", label: "Open sign-in settings" }],
        message: `Sign-in for ${name} needs to be set up on this server.`,
      };
    case "key-storage":
    case "sign-in-storage": {
      const notReady = kind === "key-storage" ? keyCopy.storageNotReady : savedSignInCopy.storageNotReady;
      return youRunThisServer
        ? { checkAgain: true, links: [{ href: keyStorageSetupGuide, label: "Open setup guide" }], message: notReady, settings }
        : { checkAgain: true, links: [], message: `${notReady} ${askAnAdmin}` };
    }
    case "browser-host":
      return { checkAgain: false, links: [chooseAnother], message: `This server can’t open the browser ${name} needs.` };
    case "host":
      return { checkAgain: false, links: [chooseAnother], message: `This server can’t run ${name} here.` };
    case "testing":
      return { checkAgain: false, links: [chooseAnother], message: `${name} is still in testing here.` };
    case "unsupported-browser":
      return { checkAgain: false, links: [chooseAnother], message: `This version of DataConnect can’t set up browser sign-in for ${name}.` };
    case "unsupported-import":
      return { checkAgain: false, links: [chooseAnother], message: `This version of DataConnect can’t import files from ${name}.` };
    case "unsupported":
      return { checkAgain: false, links: [chooseAnother], message: `This version of DataConnect can’t add ${name}.` };
    case "verification":
      return {
        checkAgain: true,
        links: [{ href: "/settings/data-source-updates", label: "Data source updates" }],
        message: `DataConnect couldn’t verify the installed files for ${name}.`,
      };
    case "unchecked":
      return { checkAgain: true, links: [], message: `Couldn’t check whether ${name} can be added.` };
  }
}

/** The same browser readiness reason is used on the sign-in route and during source selection. */
export function browserSetupBlock(name: string, reason: ConnectorReadinessReason | null): AddSourceBlock {
  switch (reason) {
    case "host_requirement_unmet": return addSourceBlockCopy(name, "browser-host");
    case "artifact_invalid": return addSourceBlockCopy(name, "verification");
    case "not_supported": return addSourceBlockCopy(name, "unsupported");
    case "not_implemented":
    case "not_published": return addSourceBlockCopy(name, "unsupported-browser");
    case "catalog_loading":
      return { autoCheck: true, checkAgain: true, links: [], message: `Checking whether ${name} can be added…` };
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
  /** An example, worded as one so that it cannot be read as a typed name: "For example: Amazon, work". */
  namePlaceholder: (name: string) => `For example: ${name}, work`,
  already: "You already have",
  addsAnother: "This adds another account.",
} as const;

export function newServiceNote(name: string): string {
  return `${name} is new in DataConnect. It has not been tried with many accounts yet.`;
}

/** True for the tiers the design calls new: development and preview. */
export function isNewService(tier: string | null | undefined): boolean {
  return tier === "development" || tier === "preview";
}

/** "Accepted: .zip, .xml, up to 8 GB each." */
export function acceptedFilesLine(extensions: readonly string[], names: readonly string[], maxBytes: number | null | undefined): string {
  const accepted = [...names, ...extensions].join(", ");
  const size = maxBytes ? `, up to ${formatBytes(maxBytes)} each` : "";
  return `Accepted: ${accepted || "the file the data source exports"}${size}.`;
}

/** What the link to a source's folder step says under its name. */
export function folderLinkWords(folder: { next?: boolean; unfinished: { received: number; total: number } | null }): string | undefined {
  if (folder.unfinished) return `Unfinished upload: ${formatBytes(folder.unfinished.received)} of ${formatBytes(folder.unfinished.total)} saved`;
  return folder.next ? "Next, when this part is done." : undefined;
}

// Upload limits match the file manager's binary count (1,024 per unit). Saying "up to 8 GB" instead of
// "8.6 GB" never promises a file the server refuses, such as one Windows shows as 8.3 GB.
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
