// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Words on the "Connect <Name>" pages (design "Page 2"). Kept in one file so
 * the design file and the screen can be compared line by line.
 */

import { type DataHome, dataHomePhrase } from "./data-home.ts";

export const connectHeading = (name: string): string => `Connect ${name}`;

export const gettingReadyCopy = {
  installing: (name: string) => `Installing support for ${name}…`,
  checking: (name: string) => `Checking that ${name} is ready…`,
  downloadFailed: (name: string) => `Couldn't download support for ${name}.`,
  unconfirmed: (name: string) => `DataConnect hasn't confirmed ${name} is ready.`,
  nothingInstalled: "Nothing was downloaded. Try again in a moment.",
  stillUnconfirmed: "It may still be getting ready. Check again in a moment.",
  retry: "Try again",
  checkAgain: "Check again",
  whatWentWrong: "What went wrong",
} as const;

export const signInCopy = {
  lead: (name: string) =>
    `If ${name} asks you to sign in or enter a code, do it in the browser.`,
  storage: (name: string, home: DataHome) =>
    `DataConnect encrypts your password ${dataHomePhrase(home)} and sends it only to ${name}.`,
  detailsStep: "Enter your sign-in details",
  signInStep: (name: string) => `Sign in to ${name}`,
  saveSignIn: "Save my sign-in so DataConnect can sign in again without me",
  button: connectHeading,
} as const;

export const keyCopy = {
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

export const fileCopy = {
  lead: (name: string) => `${name} has no sign-in. You export a file from it and give the file to DataConnect.`,
  exportStep: "Export your data",
  chooseStep: "Choose the file",
  button: "Import",
  checkFirst: "Check the file first",
  addTo: (existingName: string) => `Add to ${existingName}`,
  separate: "Keep as a separate data source",
} as const;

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
  startStep: "Run the sync command in the same terminal.",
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
  readonly message: string;
  readonly links: readonly SetupLink[];
  readonly checkAgain: boolean;
  readonly settings?: readonly string[];
}

export type AddSourceBlockKind =
  | "provider-settings"
  | "key-storage"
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

const chooseAnother = { href: "/sources/add", label: "Choose another service" } as const;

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
        links: [{ href: "/deployment/provider-apps", label: "Open sign-in settings" }],
        message: `Sign-in for ${name} needs to be set up on this server.`,
      };
    case "key-storage":
      return {
        checkAgain: true,
        links: [{ href: keyStorageSetupGuide, label: "Open setup guide" }],
        message: keyCopy.storageNotReady,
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
        links: [{ href: "/settings/packages", label: "Data source updates" }],
        message: `DataConnect couldn't verify the installed files for ${name}.`,
      };
    case "unchecked":
      return { checkAgain: true, links: [], message: `Couldn't check whether ${name} can be added.` };
  }
}

/** The same browser readiness reason is used on the sign-in route and during source selection. */
export function browserSetupBlock(name: string, reason: string | null): AddSourceBlock {
  switch (reason) {
    case "host_requirement_unmet": return addSourceBlockCopy(name, "browser-host");
    case "artifact_invalid": return addSourceBlockCopy(name, "verification");
    case "not_implemented":
    case "not_published": return addSourceBlockCopy(name, "unsupported-browser");
    default: return addSourceBlockCopy(name, "unchecked");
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
