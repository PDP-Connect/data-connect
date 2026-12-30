// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scene format. A scene is a list of owner-visible steps run against a
 * fresh reference server (setup, runs, clock moves, owner actions), then the
 * pages to photograph. Messages are the connector protocol's own type, so a
 * protocol change breaks a scene at type-check; the runtime's validators
 * reject at seed time what the product would reject.
 */

import type { EmittedMessage } from "@pdpp/connector-protocol"

type RecordMessage = Extract<EmittedMessage, { type: "RECORD" }>

/** A protocol message; `emitted_at` on records is filled in when the run starts. */
export type SceneMessage =
  | Exclude<EmittedMessage, RecordMessage>
  | (Omit<RecordMessage, "emitted_at"> & { emitted_at?: string })
  /** Stop here until the shots are taken: the run is still going. */
  | { type: "_hold" }
  | { type: "_fileRead"; outcome: "opened" | "wrong_key" }

export interface Script {
  readonly messages: readonly SceneMessage[]
  /**
   * How the owner answers each INTERACTION, by request id. "leave" keeps it
   * open (the run waits for the person). Default "success".
   */
  readonly answers?: Readonly<Record<string, "success" | "cancelled" | "leave">>
}

/** A shipped manifest key under reference-implementation/test/fixtures/shipped-manifests/connectors. */
export type ConnectorKey = string

type ApprovalRequestSource = {
  readonly source: ConnectorKey
  readonly streams: readonly string[]
  readonly accounts?: readonly string[]
  readonly since?: string
}

type SceneFile = { readonly name: string; readonly text: string; readonly mimeType: string }

export type SceneStep =
  /** Press the real Home setup skip action; its browser cookie survives later pages. */
  | { readonly skipSetup: true }
  /**
   * Add a data source the way the owner does. Static-secret connectors: draft
   * connection, then the sign-in capture, which starts the first sync. Others:
   * the connector's own "run" action. `as` names the connection for later steps
   * and page paths.
   */
  | {
      readonly connect: ConnectorKey
      readonly as: string
      readonly displayName?: string
      readonly fields?: Readonly<Record<string, string>>
      readonly secret?: Readonly<Record<string, string>> | string
      /** "auto": one schema-valid record for each of the first two streams, then DONE. */
      readonly first: Script | "auto"
    }
  /** Start adding a static-secret source and stop before the sign-in is saved. */
  | { readonly draft: ConnectorKey; readonly as: string; readonly displayName?: string; readonly fields?: Readonly<Record<string, string>> }
  | { readonly fileUpload: { readonly on: string; readonly name: string; readonly text: string; readonly prefixBytes?: number; readonly fields?: Readonly<Record<string, string>> } }
  /**
   * Make the connector's program unavailable (no install answers for it), as
   * after an uninstall. A faked fact, so the scene counts as `seededBy: "store"`.
   */
  | { readonly uninstall: string }
  /** Damage the installed entrypoint for a service in a preceding catalog step. */
  | { readonly damageInstalledFiles: { readonly connector: string; readonly version: string } }
  /**
   * Installed and newer-available versions for these connectors, so the console offers updates.
   * The scene catalog replaces the ghcr.io one (unreachable from a scene); see scene-catalog.ts.
   * With world seams (world/registry.ts), the world's registry publishes both versions and the owner
   * install route installs `installed` through the server's own install service; scene-catalog.ts
   * answers only on an older checkout without them.
   */
  | { readonly catalog: readonly { readonly connector: string; readonly installed: string; readonly available: string }[] }
  /**
   * Turn a dial while the steps run, e.g. "catalogue=down". Steps otherwise run with every live
   * dependency answering; the scene's `dials` apply once the steps are done.
   */
  | { readonly dial: string }
  /** Turn on one switch under Settings > Early features, named by its visible title. */
  | { readonly enableEarlyFeature: "Chat" | "Data sources still in development" }
  /** Make these connectors known to the server (the catalog lists them) without adding a source. */
  | { readonly register: readonly ConnectorKey[] }
  /** Delete one seeded record through the normal owner route in a local disposable scene. */
  | { readonly deleteSceneRecord: { readonly on: string; readonly stream: string; readonly key: string } }
  /** Require a succeeded run's skipped stream to have a genuinely measured held count of zero. */
  | { readonly expectSceneGapAtZero: { readonly on: string; readonly stream: string; readonly reason: string } }
  /** Stop an ongoing run through the owner route. */
  | { readonly cancelRun: string }
  /** Another run of a connection: "owner" is Sync now; "schedule" lets the scheduler start it. */
  | { readonly run: string; readonly via: "owner" | "setup" | "schedule"; readonly script: Script }
  /**
   * An app gets access to a source's streams through the server's real grant flow, with a scripted
   * client: dynamic registration, pushed request, the owner's review and approval. No row is written.
   * `as` names the grant for a later `revokeGrant`. Set `allConnections` to request all
   * accounts of this service added earlier in the scene. A new registration defaults to a local return;
   * choose a web return to exercise an ordinary app. The fixture never visits the return address.
   */
  | { readonly grant: { readonly allConnections?: true; readonly sameClient?: true; readonly client: string; readonly source: ConnectorKey; readonly streams: readonly string[]; readonly as: string; readonly readStream?: string; readonly returnTarget?: "web" } }
  /**
   * The owner fills the connector's own setup form in the console and presses its button, as a person
   * does. The scene connector answers the first sync with `first` (a failed DONE is a rejected key).
   * `fill` maps a field's visible label (a substring) to what is typed.
   * `file` supplies a fictional export to the file input.
   */
  | {
      readonly form: {
        readonly as: string
        readonly button: string
        readonly connector: ConnectorKey
        readonly file?: SceneFile
        readonly fill: Readonly<Record<string, string>>
        readonly first: Script
        readonly path: string
      }
    }
  /**
   * An app asks for access and the request waits for the owner: dynamic registration and the pushed
   * request, no review. `as` names it for `{request:<as>}` (the request URI the consent page takes)
   * and `{approval:<as>}` (the pending approval's id).
   */
  | { readonly request: ApprovalRequestSource & { readonly client: string; readonly as: string; readonly extra?: ApprovalRequestSource; readonly review?: boolean; readonly verifiedDomain?: true } }
  /** Review and allow an earlier request through the server before opening its return page. */
  | { readonly approveRequest: string }
  /** A registered app starts the OAuth account picker. A ChatGPT return is registration metadata only; no scene follows it. */
  | { readonly picker: { readonly client: string; readonly as: string; readonly returnTarget?: "chatgpt" } }
  /**
   * The owner saves a shared sign-in app's details (Settings, Sign-in apps) through the server's own
   * route, e.g. `{ group: "shared-google-oauth-app", values: { client_id: "…", client_secret: "…" } }`.
   */
  | { readonly providerApp: { readonly group: string; readonly values: Readonly<Record<string, string>> } }
  /** The owner revokes an app's access (the grant's own revoke call). */
  | { readonly revokeGrant: string }
  /**
   * The admin runs the first-invite check (People, Before you invite someone) with this sign-in name,
   * through the server's own route. The scene fails if the check does not pass.
   */
  | { readonly firstInvite: { readonly signInName: string; readonly name?: string } }
  /**
   * The admin invites a person and they accept the link with a password, through the server's own
   * routes. `paused` then has the admin pause them. Needs a `firstInvite` step before it.
   */
  | { readonly person: { readonly name: string; readonly signInName: string; readonly paused?: true } }
  /** The admin makes an invitation and nobody opens it: it stays under Invitations. Needs a `firstInvite` step before it. */
  | { readonly invitation: { readonly name: string } }
  /** Move the scene clock, e.g. "+2h", "-6d", "+30m". */
  | { readonly clock: string }
  /** A real owner action through the owner API. */
  | { readonly owner: "pause" | "resume" | "revoke" | "rename"; readonly on: string; readonly name?: string }
  /**
   * The admin chooses their own sign-in name: the check before a first invitation
   * (`POST /owner/people/first-invite`). Supply a display name if the fixture admin has none.
   */
  | { readonly adminSignInName: string; readonly adminDisplayName?: string }
  /** The admin makes an invitation (`POST /owner/people/invites`). `{invite:<as>}` in a page path is its token. */
  | { readonly invite: { readonly as: string; readonly name: string } }
  /**
   * The invited person opens the link signed out and joins with a password (`/owner/invite/accept`).
   * The person is named by the invitation's `as` in later steps and in a page's `signedInAs`.
   */
  | { readonly accept: { readonly invite: string; readonly signInName: string; readonly password: string; readonly name?: string } }
  /** The admin pauses or removes a person (`POST /owner/people/:id/access`). */
  | { readonly personAccess: { readonly person: string; readonly action: "pause" | "remove" } }
  /**
   * Later steps act as this person, in their own browser, until the next `actAs`. "admin" returns
   * to the admin. Data a person adds is theirs.
   */
  | { readonly actAs: string }
  /**
   * A direct write for a state no owner or runtime path reaches. Marks the
   * scene `seededBy: "store"`. Runs inside the server's storage, after the
   * steps before it.
   */
  | { readonly store: string; readonly why: string; readonly sql: readonly string[] }

/** These scenes run without the desktop service that handles reachability. */
export const missingBackgroundReachability = {
  match: "status of 409 \\(Conflict\\) \\[/api/reachability/(?:catalog|state|host-settings|host-capabilities)(?:\\?[^\\]]*)?\\]$",
  why: "This scene has no desktop background service, so its reachability routes return 409.",
} satisfies ExpectedConsole

export interface ScenePage {
  /**
   * Path with `{conn:<as>}`, `{run:<as>}` (the last run of that connection), `{trace:<as>}` (that run's
   * trace id), `{grant:<as>}`, `{request:<as>}`, `{approval:<as>}`, `{invite:<as>}` (an invitation's token) and `{date}` (the scene's day, YYYY-MM-DD)
   * placeholders.
   */
  readonly path: string
  /** Visible text that proves the page shows the scene's state. */
  readonly expect: string
  /** The page's heading, as a person reads it. */
  readonly heading?: string
  /**
   * More visible text the page must show: each is a sentence that would be false if the page had the wrong facts.
   * `{ in, text }` must be inside the section under the heading named `in`, not merely somewhere on the page.
   */
  readonly also?: readonly (string | { readonly in: string; readonly text: string })[]
  /** Text the page must not show, at any moment from its first paint: it would be false for this scene's facts. */
  readonly absent?: readonly string[]
  /** Supply healthy host status, optionally with an empty list of available ways to connect. */
  readonly healthyReachability?: true | "no-ways"
  /** Show the page as in the desktop app's own window, where links the app handles itself take the place of downloads. */
  readonly desktopWindow?: true
  /** Show a non-redeemable recovery code in this invitation capture. */
  readonly practiceRecoveryCode?: true
  /**
   * Sentences a screen reader must hear exactly once. Read from the page's accessibility tree, which leaves out
   * what is behind an open dialog, so a copy of a sentence kept in the page under a dialog does not count.
   */
  readonly heardOnce?: readonly string[]
  /** Choose this fictional export before pressing the page button. */
  readonly file?: SceneFile
  readonly folder?: { readonly name: string; readonly files: Readonly<Record<string, string>> }
  /** Delay only matching GET requests while photographing this page. */
  readonly delayRead?: string
  /** Drop only matching GET requests without a response while photographing this page. */
  readonly unavailableRead?: string
  /** Fail this reference-server read with HTTP 503 while photographing the page. */
  readonly failRead?: string
  /** Check Home sections while only the owner summary read is deliberately pending. */
  readonly holdHomeSummary?: "release" | "reject"
  /** Fail this reference-server read only once the page is ready to submit. */
  readonly failReadBeforePress?: string
  /** Expected fault states are photographed and still checked for their expected text. */
  readonly captureFault?: "error" | "loading-after-deadline" | "server-unavailable"
  /** Visible progress to see before the same region offers Reload in a prolonged-loading capture. */
  readonly beforeRecovery?: string
  /** Hold the first server action so the scene captures the pending form. */
  readonly holdFirstAction?: boolean
  /** Hold a file part in transit after the browser has restored its saved offset. */
  readonly holdFileChunk?: Readonly<Record<string, string>>
  /**
   * From the invite intro the page opens on, press Continue, choose a password, fill the form and
   * press Continue, ending on the recovery code. With `landOnHome`, then say the code is saved and
   * press Continue, ending on where the person lands. Acceptance spends the invite, so each size
   * and theme starts with a fresh world.
   */
  readonly acceptInvite?: { readonly signInName: string; readonly password: string; readonly landOnHome?: true }
  /** The page's actions change what the server holds (they make an invitation, pass a check), so each size and theme starts with a fresh world. */
  readonly changesWorld?: true
  /**
   * Load the page again after its actions, before the shot. The account menu reads who is signed in when a page
   * loads, so a name the actions saved (the before-invite check's "Your name") shows in it only on the next load.
   */
  readonly reloadAfterActions?: true
  /** Press this button before the shot. Each size and theme starts with a fresh world. */
  readonly press?: string
  /** Fail the approval made by the press, indicating whether the request is still usable. */
  readonly approvalSubmitRetryable?: boolean
  /** Approve while the Connect page is open, then optionally read as the app. */
  readonly approveRequest?: { readonly as: string; readonly readStream?: string }
  readonly name?: string
  /**
   * Click through to a review, change the selection, open a fold, or type into a field before the photograph,
   * in order. `{password}` in text typed by label is the admin's password.
   */
  readonly actions?: readonly (
    | { readonly role: "button" | "checkbox" | "link" | "menuitem" | "radio" | "textbox"; readonly name: string; /** Match the whole name (the default for a button or menu item) or part of it. */ readonly exact?: boolean; /** Type this into the control instead of clicking it. */ readonly fill?: string }
    /** Type `text` into the field found by this label. */
    | { readonly fill: string; readonly text: string }
    /** Open the closed fold (`<details>`) whose summary says this. */
    | { readonly open: string }
  )[]
  /** Photograph signed in as this person (an `accept` step's invitation `as`). Default: the admin. */
  readonly signedInAs?: string
  /** Photograph signed out, in a browser that never signed in. */
  readonly signedOut?: true
  /** Start an approval challenge and open its server-rendered picker. */
  readonly pickerForm?: boolean
  /** Copy the setup command and pair the collector, then optionally upload the practice records. */
  readonly enrollCollector?: {
    readonly as: string
    readonly waitForSyncTime?: boolean
    readonly records?: readonly { readonly stream: string; readonly key: string; readonly data: Record<string, unknown> }[]
  }
  /**
   * How the approval's facts and decision buttons are ordered. `review`: facts, then buttons in the page
   * flow (the server-rendered review). `picker` and `pinned-review`: duration and keep sentence above the
   * sources, with a decision bar that pins only when it fits. `requireAllowEnabled` marks a scene that has
   * selected data and must exercise the enabled Allow button.
   */
  readonly approvalOrder?: {
    readonly mode: "picker" | "review" | "pinned-review"
    readonly sources: number
    readonly requireAllowEnabled?: true
    /** The sources are one service's accounts named "<prefix> 1" to "<prefix> N": check order, counts, service head and search. */
    readonly parity?: { readonly accountPrefix: string; readonly sources: number }
    /** The reviewed account names as they appear in Data sources. */
    readonly reviewAccounts?: readonly string[]
  }
  /**
   * Chat questions to type, one after another, waiting for each answer. Runs only when `SCENES_ASK_E2E=1`
   * is set and the console was built with `NEXT_PUBLIC_ASK_E2E=1`: the answers then come from the scripted
   * test model, never a real one. Without both, the page is photographed as it opens.
   */
  readonly ask?: readonly string[]
  /**
   * Console messages this page prints on purpose in this scene, with why. A message that
   * matches (and whose `requireText`, if any, is on the page) is not a finding.
   */
  readonly expectedConsole?: readonly ExpectedConsole[]
}

export interface ExpectedConsole {
  /** A regular expression source, matched against the message. */
  readonly match: string
  readonly why: string
  /** The page must also show this text, so the allowance cannot hide a different fault. */
  readonly requireText?: string
}

export interface Scene {
  readonly id: string
  readonly title: string
  readonly timezoneId?: string
  readonly journey?: string
  readonly step?: number
  /**
   * "deployed": the console runs without the local connector manifests a deployed image does
   * not carry. Names and marks must then come from the server.
   */
  readonly image?: "deployed"
  /** Public reverse-proxy address forwarded by the scene browser; the harness serves on loopback. */
  readonly publicOrigin?: string
  /** Origin the practice server advertises, independently of the browser headers. */
  readonly advertisedOrigin?: string
  /** Connector releases absent from this world’s catalogue, even if the owner has saved records. */
  readonly catalogueWithdrawn?: readonly ConnectorKey[]
  /** Set the disposable proof the desktop app gives its own console webview. */
  readonly localDesktop?: boolean
  /**
   * How the world's outside dependencies behave (world/dials.ts), e.g. `{ catalogue: "down" }`.
   * Boot dials (search, password) hold from the start; live dials once the steps are done.
   */
  readonly dials?: Readonly<Record<string, string>>
  readonly steps: readonly SceneStep[]
  readonly pages: readonly ScenePage[]
  /**
   * The scene cannot put its page in the state the page is for: what the app or the world lacks. The scene
   * still runs and its pictures show what it reaches; the reason is in the manifest.
   */
  readonly notReached?: string
}

export function defineScene<const T extends Scene>(scene: T): T {
  return scene
}

/** A record with its key taken from the data's primary key field. */
export function record(stream: string, key: string, data: Record<string, unknown>): SceneMessage {
  return { data: data as RecordMessage["data"], key, stream, type: "RECORD" }
}

export function done(records: number): SceneMessage {
  return { records_emitted: records, status: "succeeded", type: "DONE" } as SceneMessage
}

export function seededBy(scene: Scene): "runtime" | "store" {
  // A `catalog` step installs through the owner install route now: a runtime path, not a direct write.
  return scene.steps.some(step => "store" in step || "uninstall" in step || "damageInstalledFiles" in step) ? "store" : "runtime"
}
