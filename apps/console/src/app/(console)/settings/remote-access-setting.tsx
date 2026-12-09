"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Input } from "@pdpp/operator-ui/ui/input";
import { OpenExternalLink } from "../components/open-external-link.tsx";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import type { DataHome } from "../sources/add/data-home.ts";
import { Text } from "@pdpp/brand-react";
import { CheckPage, type Crumb, TaskPage } from "../components/page-kinds.tsx";
import type { HostSettings } from "pdpp-reference-implementation/reachability-host-settings";
import type {
  projectInventory,
  projectRoute,
  projectRuntimeReview,
} from "pdpp-reference-implementation/reachability-projection";
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Field } from "../components/field.tsx";
import { migrateLegacySetupReservations } from "../../../lib/legacy-setup-reservations.ts";
import { canOpenOwnerPasswordWindowAction, requestOwnerPasswordWindowAction } from "./owner-password-first-setup-actions.ts";
import { EarlierSetupCard } from "./earlier-setup-card.tsx";
import { ProviderSetup } from "./provider-setup.tsx";
import { type ServiceEntry, setupCards } from "./setup-services.ts";
import { serviceHeading, serviceName, stableAddressNeeded, wayWords, wayWordsById } from "./way-words.ts";
import { requestReachability } from "./reachability-client.ts";
import { OnCard } from "./on-card.tsx";
import { type CheckOutcome, createRecheckLoop } from "./recheck-loop.ts";
import { CHECKING_LINE, hasCurrentRouteProof, routeCheckPassed, type Attention, attentionSentence, journalUnreadableWarning, listedRoutes, needsActionSentence, recheckDelay, routeAttention, routeCardProofLine, routeHeadline, routeSentence } from "./route-display.ts";
import {
  type DisplayError,
  Diagnostics,
  DiagnosticsContext,
  ErrorNotice,
  RemoteAccessFiles,
  type Recover,
  RecoveryContext,
  ReachabilityFailure,
  diagnosticsText,
  toDisplayError,
} from "./diagnostics.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import { DOES_NOT_COME_BACK, type StayOnState, stayOnWords, TURNING_ON_AGAIN } from "./stay-on-status.ts";
import { StayOnNoticeView } from "./stay-on-notice.tsx";
import { relativeTime } from "@pdpp/display/relative-time";
import { formatLocalTime, plain } from "./plain-text.ts";
import { isOpenThroughRoute } from "./remote-origin.ts";
import { type ActionKind, CLEANUP_UNCONFIRMED, ERROR_MESSAGES, publicError, SERVICE_DETAILS } from "./reachability-errors.ts";
import { ConsentFacts, RuntimeRouteConsentCard, splitFacts, UnknownFactsCount } from "./reachability-consent.tsx";
import {
  type Action,
  type Draft,
  type Prepared,
  PreparationStopped,
  type Review,
  changedFacts,
  operationOutcome,
  pickUsage,
  prepareTurnOn,
  reviewExpired,
  runAction,
  staleReviewCodes,
} from "./prepare-remote-access.ts";
import { lastingWayToSetUp, wayList } from "./choose-way.ts";
import { OriginForm, isOriginInput } from "./origin-form.tsx";
import { type AbandonDeps, confirmAbandon, type SetupStarted, startSetup } from "./setup-attempt.ts";
import { browserPendingAbandons } from "./pending-abandons.ts";
import { WaysList } from "./choose-way.tsx";
import {
  type Blocks,
  funnelPolicyActionId,
  funnelPolicyBlock,
  recommendedWay,
  wayRow,
  wayUnusable,
} from "./choose-way.ts";
import { AllowCard, TurnOnCard, TurningOnChecklist, checklistStep } from "./turn-on.tsx";
import { Button } from "../components/button.tsx";
import { BoundedLoading } from "../components/bounded-loading.tsx";
import { canRestartDesktop, type DesktopRestartOffer } from "./desktop-restart.ts";
import { restartDataConnect } from "./failure-recovery.ts";
import { passwordStatus, usePasswordWindow } from "./password-gate.ts";
import { technicalCapabilityLabel, technicalPasswordState } from "./technical/technical-words.ts";
import { enumLabel } from "../lib/enum-labels.ts";
import { OperationCodes, RouteAddressDetails } from "./route-details.tsx";
import { ValueReading } from "./value-reading.tsx";
import { SameWifiPausedNotice } from "../components/same-wifi-paused.tsx";
import { readSameWifiPauseReason } from "../lib/same-wifi-paused.ts";

// The desktop preserves the Console URL across a managed stack restart, even if
// the origin changes. This marker opens the list only: it carries no way or approval.
const CHOOSE_REMOTE_ACCESS_WAY = "choose-remote-access-way";
// The marker is read once per mount from the URL the desktop restart preserves; this page
// rewrites it only alongside its own state, so nothing needs to subscribe to URL changes.
const noUrlSubscription = () => () => {};
const readChooseWayFromUrl = () => new URLSearchParams(window.location.search).get(CHOOSE_REMOTE_ACCESS_WAY) === "1";
const serverHasNoUrl = () => null;

type Inventory = ReturnType<typeof projectInventory>;
type Route = ReturnType<typeof projectRoute> & { stopRequested?: boolean };
type Operation = {
  cleanupConfirmed?: boolean;
  failureCode?: string | null;
  handle?: unknown;
  kind?: "start" | "stop" | "check";
  operationId: string;
  stage: string;
  recovery: { available: boolean; reason: string } | null;
};
type State = {
  evidenceSource?: "synthetic" | null;
  hasAddressHistory?: boolean | null;
  recovery?: { pending: boolean; blockedBy: string | null; actions: string[] };
  journalScan?: "ok" | "unavailable";
  journalUnreadable?: number;
  operations?: Operation[];
  lifecycle?: {
    handle: Route["handle"] | null;
    phase: string;
    confinement: { known: boolean; value?: boolean };
    cleanup: string;
    reason?: string | null;
    stopRequested: boolean;
  };
  routes: Route[];
  reasons: Record<string, string>;
  services?: ServiceEntry[];
  /** False while the owner has not chosen a password. Absent means there is nothing to ask. */
  passwordSet?: boolean;
  starting: boolean;
  /** An address that stays on across restarts, and which listed route it is. Absent on hosts that keep nothing on. */
  stayOn?: StayOnState | null;
};
// What the preparation chain has produced for the way on screen.
type Prep =
  | { status: "idle" }
  | { status: "preparing" }
  | { status: "done"; providerId: string; result: Prepared };

// A read that got no answer: the service is restarting (saving the password
// restarts it) or is down. The card goes stale, its status line says the
// service can't be reached and keeps the code under Details, and the next poll
// retries. No error card. A read the service answered with an error, even its
// generic one, is a real failure and shows its card. A read that outlived its
// deadline (reachability_unavailable from the transport) also shows the check
// card: the service may still be working on it, so "can't reach" would be
// wrong, and the owner can try again.
const gotNoAnswer = (code: string) => code === "service_unreachable";
// How old the page's catalog may get before it is read again. A computer that answers at once is read
// with every poll (3 s). A slow one is read after eight times as long as the last read took, so the
// reads use about an eighth of its time, and never less often than once a minute.
const CATALOG_MIN_REFRESH_MS = 3_000;
const CATALOG_MAX_REFRESH_MS = 60_000;
const CATALOG_COST_FACTOR = 8;
const catalogRefreshAfter = (tookMs: number) =>
  Math.min(CATALOG_MAX_REFRESH_MS, Math.max(CATALOG_MIN_REFRESH_MS, tookMs * CATALOG_COST_FACTOR));

/**
 * The Off status row: one inline text flow, so on a narrow screen the words
 * wrap under the dot instead of splitting into columns. As the start card's
 * header band it carries the divider (`framed`); above Step 1 it floats alone.
 */
function OffStatusRow({ possiblyLive, framed = false, localOnly = true }: { possiblyLive: boolean; framed?: boolean; localOnly?: boolean }) {
  return (
    <p className={`rr-g-text-body font-medium ${framed ? "border-b px-4 py-3" : ""}`} role="status">
      <span aria-hidden="true" className="mr-2 inline-block size-2.5 rounded-full bg-muted-foreground/50 align-middle" />
      {possiblyLive ? "Unknown, possibly live " : "Off "}
      {possiblyLive || !localOnly ? null : <span className="font-normal text-muted-foreground">· Only this computer can open DataConnect.</span>}
    </p>
  );
}

/** The selected way, when this computer can no longer run it. The list above stays; choosing another way is the person's call. */
function BlockedWay({ title, reason, link }: { title: string; reason?: string; link?: { label: string; href: string } }) {
  return (
    <div className="rr-g-stack" role="alert">
      <p className="rr-g-verdict">{title} can't be used now.</p>
      <p className="rr-g-second">
        {reason ?? "This computer no longer offers it."}{" "}
        {link ? (
          <OpenExternalLink className="underline underline-offset-4" href={link.href} rel="noreferrer" target="_blank">
            {link.label} ↗
          </OpenExternalLink>
        ) : null}
      </p>
    </div>
  );
}

/** How long the page waits before it runs an unfinished startup check again by itself, on an install that never had an address. */
const AUTO_CHECK_RETRY_MS = 30_000;

/** Getting a way ready touches the host and sometimes the service's own servers; past this the page stops waiting. */
const PREPARE_DEADLINE_MS = 60_000;

/** With a way on, the page opens on it. Another way is one fold away, and starts by turning this one off. */
function DifferentWay({ busy, onTurnOff }: { busy: boolean; onTurnOff: () => void }) {
  return (
    <details>
      <summary className="rr-g-text-body cursor-pointer text-muted-foreground">Use a different way</summary>
      <div className="rr-g-stack">
        <p className="rr-g-text-body">Turn this address off first, then choose another way.</p>
        <div className="flex flex-wrap gap-3">
          <Button tone="outlined" disabled={busy} onClick={onTurnOff} type="button">
            Turn off and choose another way
          </Button>
        </div>
      </div>
    </details>
  );
}

/** Operating systems the host can run remote access on. The server reports its own as `host.platform`. */
const REMOTE_ACCESS_PLATFORMS: ReadonlySet<string> = new Set(["linux", "darwin"]);

/**
 * The page when remote access cannot run on this computer, or when the host did not say which kind of
 * computer it is: one sentence, and what does work. `platform` is null when the host gave no usable answer.
 */
function PlatformNotice({ platform }: { platform: string | null }) {
  return (
    <div className="rr-g-stack" role="status">
      <p className="rr-g-verdict">
        {platform === null
          ? "DataConnect can't tell what kind of computer this is, so remote access can't be turned on here."
          : `Remote access isn't available on ${platform === "win32" ? "Windows" : "this computer's system"} yet.`}
      </p>
      <p className="rr-g-second">Assistants that run on this computer can still connect to DataConnect here.</p>
    </div>
  );
}

/** Why remote access could not be checked, from the host's own reason. A reason this page has no words for is left out, not guessed. */
function recoveryBlockedWords(reason: string | null): string {
  const why =
    reason === "recovery_timed_out"
      ? "Checking addresses from before the restart took too long."
      : reason === "routes_unsettled"
        ? "An address from before the restart didn't finish turning on or off."
        : null;
  return `${why ? `${why} ` : ""}Check again before setting up an address.`;
}

export function RemoteAccessSetting({
  assistantName,
  prepareDeadlineMs = PREPARE_DEADLINE_MS,
  abandonWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  assistantReach,
  home = "desktop",
  request = requestReachability,
  appVersion,
  technical = false,
  restart = null,
  canOpenPasswordWindow = canOpenOwnerPasswordWindowAction,
  openPasswordWindow = requestOwnerPasswordWindowAction,
  migrateReservations = migrateLegacySetupReservations,
  frame,
}: {
  assistantName?: string;
  /** How long getting the selected way ready may take before the page stops waiting and offers Try again. */
  prepareDeadlineMs?: number;
  /** Waits between tries of an abandon the host did not acknowledge. */
  abandonWait?: (ms: number) => Promise<void>;
  /** Set when the assistant being connected runs on the internet: only ways that give an internet address are offered. */
  assistantReach?: "internet";
  home?: DataHome;
  request?: typeof requestReachability;
  appVersion?: string;
  technical?: boolean;
  /** The desktop host's restart offer; null where DataConnect is not run by the desktop app. */
  restart?: DesktopRestartOffer | null;
  /**
   * The page's head. Given, the setting draws the page kind its state calls for (GRAMMAR, round 2):
   * a Task while remote access is set up or on, a Check when something is wrong (an error, a
   * background service that does not answer, a host that cannot run it).
   */
  frame?: { title: string; trail: readonly Crumb[] };
  canOpenPasswordWindow?: typeof canOpenOwnerPasswordWindowAction;
  openPasswordWindow?: typeof requestOwnerPasswordWindowAction;
  migrateReservations?: typeof migrateLegacySetupReservations;
}) {
  const dates = usePersonDate();
  const [host, setHost] = useState<{ known: true; value: HostSettings } | { known: false; reason: string }>({
    known: false,
    reason: "loading",
  });
  const [port, setPort] = useState("");
  const [capabilities, setCapabilities] = useState<
    Record<string, { known: boolean; value?: boolean | string; reason?: string }>
  >({});
  // Turning on needs a platform the host confirmed as supported: not yet read, missing, unknown or
  // malformed all wait, and only a named unsupported system (or no usable answer) is explained.
  const [capabilitiesRead, setCapabilitiesRead] = useState(false);
  const reportedPlatform = capabilities["host.platform"];
  const reportedName =
    reportedPlatform?.known === true && typeof reportedPlatform.value === "string" && reportedPlatform.value !== ""
      ? reportedPlatform.value
      : null;
  const unsupportedPlatform = reportedName !== null && !REMOTE_ACCESS_PLATFORMS.has(reportedName) ? reportedName : null;
  const platformConfirmed = reportedName !== null && unsupportedPlatform === null;
  const platformUnknown = capabilitiesRead && reportedName === null;
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [state, setState] = useState<State>({ routes: [], reasons: {}, starting: false });
  const stateNow = useRef(state);
  stateNow.current = state;
  const [stateLoaded, setStateLoaded] = useState(false);
  // The way on screen, owned here. It is set when the owner picks a way and
  // when preparation starts for one. After that a catalog poll changes only
  // which way carries the Recommended badge, never the way being prepared.
  const [pinned, setPinned] = useState<string | null>(null);
  // The server render cannot read the browser URL. Do not choose a default until
  // the first client read, or a remount could prepare it ahead of the marker.
  const urlChoosesWayManually = useSyncExternalStore(noUrlSubscription, readChooseWayFromUrl, serverHasNoUrl);
  const [choseWayManuallyHere, setChoseWayManuallyHere] = useState(false);
  const chooseWayManually: boolean | null = choseWayManuallyHere ? true : urlChoosesWayManually;
  // Ways whose own setup ended blocked on an administrator step.
  const [blocks, setBlocks] = useState<Blocks>({});
  // Why the console moved off a way the owner was on.
  // Bumped whenever the way on screen changes. A preparation or click binds to
  // the value it started with and sends nothing positive once it has moved on.
  const selection = useRef(0);
  const [prep, setPrep] = useState<Prep>({ status: "idle" });
  const [prepError, setPrepError] = useState<DisplayError | null>(null);
  // Bumped to run the preparation chain again.
  const [prepRun, setPrepRun] = useState(0);
  // Labels of facts that changed since the owner last saw the review.
  const [changed, setChanged] = useState<string[] | null>(null);
  const shownReview = useRef<Review | null>(null);
  const [runtimeReview, setRuntimeReview] = useState<{
    routeId: string;
    generation: number;
    snapshot: ReturnType<typeof projectRuntimeReview>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  // Set in the click handler's own tick: `busy` renders only after it, so a fast second click would otherwise pass.
  const changing = useRef(false);
  const [stale, setStale] = useState(false);
  // The last read that got no answer, for Details under the stale line.
  const [noAnswer, setNoAnswer] = useState<DisplayError | null>(null);
  const [error, setError] = useState<DisplayError | null>(null);
  const [checkingEarlier, setCheckingEarlier] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  // After Cancel: the host is turning it off, or could not confirm it is off.
  const [cancel, setCancel] = useState<"stopping" | "unconfirmed" | null>(null);
  // Automatic proof re-check. `rechecking` holds routes with a check under way;
  // `recheckFailure` the code of one that failed too often in a row, and the
  // proof time it failed on: a later proof from the host clears it.
  const [rechecking, setRechecking] = useState<ReadonlySet<string>>(new Set());
  const [recheckFailure, setRecheckFailure] = useState<Readonly<Record<string, { code: string; observedAt: string | null }>>>({});
  // Routes the owner has moved past by choosing Turn on again or Turn off.
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(new Set());
  // A stop the owner must confirm first: this page is open through the address being turned off.
  const [confirmStop, setConfirmStop] = useState<{ route: Route; again: boolean; farAway: boolean } | null>(null);
  const [confirmTurnOn, setConfirmTurnOn] = useState<Review | null>(null);
  const [confirmPortSave, setConfirmPortSave] = useState(false);
  // The stop was confirmed from far away; this page is about to stop working.
  const [closingPage, setClosingPage] = useState(false);
  // A far-away stop whose request died with no answer from the host: the route may still be on.
  // `checked` is what a read of the host said afterwards; it never assumes the stop worked.
  const [stopUnconfirmed, setStopUnconfirmed] = useState<{ routeId: string; checked: "none" | "still-on" | "no-answer"; checkedWhen?: string } | null>(null);
  // Track the displayed address and keep its change notice through later polls.
  const [seenAddress, setSeenAddress] = useState<{ origin: string; changed: boolean } | null>(null);
  // Set by Turn on again: turn on as soon as the next review is ready, but only if it shows the
  // facts the host recorded as approved for the route being replaced (null: none recorded).
  const againPending = useRef<{ approvedDigest: string | null } | null>(null);
  // Set by "Check and turn on": the way whose next ready review is applied at once.
  const turnOnAfterCheck = useRef<string | null>(null);
  // One preparation at a time per selection token, never across superseded ways.
  const preparing = useRef<{ token: number; tail: Promise<unknown> } | null>(null);
  // The expired review whose refresh is under way. The expiry timer starts no
  // second refresh for it.
  const refreshing = useRef<string | null>(null);
  const mounted = useRef(true);
  // Setup attempts this tab gave up on that the host has not acknowledged: kept in session storage, so a reload retries them.
  const [pendingStore] = useState(browserPendingAbandons);
  const [abandonUnresolved, setAbandonUnresolved] = useState(false);
  const abandonDeps = (): AbandonDeps => ({
    send: async (entry) => {
      const sent = await request("/setups/abandon", entry);
      if (!sent.ok) throw new Error("abandon failed");
    },
    pending: pendingStore,
    wait: abandonWait,
  });
  // Retries every abandon still pending, on load and when the person asks.
  async function settlePending() {
    const entries = pendingStore.list();
    const results = await Promise.all(entries.map((entry) => confirmAbandon(abandonDeps(), entry)));
    if (mounted.current) setAbandonUnresolved(results.some((confirmed) => !confirmed));
  }
  // Kept current after every render; the effect below runs the latest one once, when the page opens.
  const settlePendingNow = useRef(settlePending);
  useEffect(() => {
    settlePendingNow.current = settlePending;
  });
  useEffect(() => {
    void settlePendingNow.current();
  }, []);
  // The poll, so a repair can read the host again at once.
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const reservations = setupCards(state.services, (providerId) => serviceHeading(wayWordsById(inventory, providerId)));
  // Bumped when an action starts and when it ends. A poll started in an earlier
  // epoch is dropped. `loadSeq` and `appliedSeq` order the polls themselves.
  const actionEpoch = useRef(0);
  const loadSeq = useRef(0);
  const appliedSeq = useRef(0);
  // The one rule that orders every read of /state. A read takes a ticket when it starts; its answer
  // lands only if the card is mounted, no later read has landed and no action has started or ended
  // since. Each caller keeps its own cleanup signal for its other effects.
  const beginStateRead = () => ({ seq: ++loadSeq.current, epoch: actionEpoch.current });
  const claimStateRead = (ticket: { seq: number; epoch: number }) => {
    if (!mounted.current || ticket.seq < appliedSeq.current || ticket.epoch !== actionEpoch.current) return false;
    appliedSeq.current = ticket.seq;
    return true;
  };
  const applyState = (ticket: { seq: number; epoch: number }, next: State) => {
    if (!claimStateRead(ticket)) return false;
    setState(next);
    return true;
  };
  const seenSetup = useRef<string | null>(null);
  // Bumped by each poll above; a sign-in the owner is finishing reads its setup on each bump.
  const [setupTick, setSetupTick] = useState(0);

  async function send<T>(path: string, input?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const result = await request(path, input, signal ? { signal } : undefined);
    if (!result.ok) {
      throw new ReachabilityFailure(result);
    }
    return result.data as T;
  }
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    // A request that throws got no answer. Each read settles on its own, so
    // one throw cannot hide what another read was answered.
    type Read = Awaited<ReturnType<typeof request>>;
    type Outcome = { read: Read } | { thrown: unknown };
    const settle = (path: string) =>
      request(path).then(
        (read): Outcome => ({ read }),
        (thrown: unknown): Outcome => ({ thrown })
      );
    // Refresh detection once for the initial choice and after an owner change.
    // Polls read cached detection on the existing independent schedule, so a
    // slow provider still cannot hold up state or host-setting reads.
    let catalogLast: { outcome: Outcome; at: number; tookMs: number } | null = null;
    let catalogRead: Promise<Outcome> | null = null;
    let catalogEpoch = 0;
    let needsDetection = true;
    const readCatalog = (): Promise<Outcome> => {
      if (catalogRead === null) {
        const epoch = catalogEpoch;
        const startedAt = Date.now();
        const path = needsDetection ? "/catalog?refresh=true" : "/catalog";
        needsDetection = false;
        const run: Promise<Outcome> = settle(path).then((outcome) => {
          if (epoch === catalogEpoch) {
            catalogLast = { outcome, at: Date.now(), tookMs: Date.now() - startedAt };
          }
          if (catalogRead === run) {
            catalogRead = null;
          }
          return outcome;
        });
        catalogRead = run;
      }
      return catalogRead;
    };
    const forgetCatalog = () => {
      needsDetection = true;
      catalogEpoch++;
      catalogLast = null;
      catalogRead = null;
    };
    const catalogOutcome = async (): Promise<Outcome> => {
      const last = catalogLast;
      const answered = last !== null && "read" in last.outcome && last.outcome.read.ok;
      // Nothing held, or what is held got no answer: this poll waits for a read, as it always did.
      if (last === null || !answered) {
        return readCatalog();
      }
      if (Date.now() - last.at >= catalogRefreshAfter(last.tookMs) && catalogRead === null) {
        void readCatalog().then((outcome) => {
          if (active && "read" in outcome && outcome.read.ok) {
            void load().catch(() => undefined);
          }
        });
      }
      return last.outcome;
    };
    const load = async () => {
      const ticket = beginStateRead();
      // A poll reports on the moment it started. If an action began or ended
      // since, or a later poll already landed, this answer is out of date and
      // must not replace what the action or the later poll set.
      const outdated = () => !active || !claimStateRead(ticket);
      const [catalog, stateRead, hostRead, capabilityRead] = await Promise.all([
        catalogOutcome(),
        settle("/state"),
        settle("/host-settings"),
        settle("/host-capabilities"),
      ]);
      if (outdated()) {
        return;
      }
      const answered = (outcome: Outcome) => ("read" in outcome && outcome.read.ok ? outcome.read : null);
      const catalogResult = answered(catalog);
      const stateResult = answered(stateRead);
      const hostResult = answered(hostRead);
      const capabilityResult = answered(capabilityRead);
      // A read the service answered with an error names the problem, before one that got no answer.
      let failedRead: Extract<Read, { ok: false }> | null = null;
      let unanswered: DisplayError | null = null;
      for (const outcome of [catalog, stateRead]) {
        if ("thrown" in outcome) {
          unanswered ??= toDisplayError(outcome.thrown, "load", undefined, "check");
        } else if (!outcome.read.ok && gotNoAnswer(outcome.read.code)) {
          unanswered ??= toDisplayError(new ReachabilityFailure(outcome.read), "load", undefined, "check");
        } else if (!outcome.read.ok) {
          failedRead ??= outcome.read;
        }
      }
      setNoAnswer(unanswered);
      if (catalogResult) {
        setInventory(catalogResult.data as Inventory);
        setStale(false);
      } else {
        setStale(true);
      }
      const specific = failedRead;
      if (specific) {
        setError((current) =>
          current?.source === "action" || (current?.source === "load" && current.code === specific.code)
            ? current
            : // A read failed, so the fallback sentence names a check, never a turn-on.
              toDisplayError(new ReachabilityFailure(specific), "load", undefined, "check")
        );
      }
      if (hostResult) {
        setHost(hostResult.data as typeof host);
      }
      if (capabilityResult) {
        setCapabilities(capabilityResult.data as typeof capabilities);
        setCapabilitiesRead(true);
      }
      if (stateResult) {
        const next = stateResult.data as State;
        // Claimed above, with no await since: this applies under the same ticket.
        applyState(ticket, next);
        setStateLoaded(true);
        if (next.operations?.length) {
          setOperation((current) => (current?.stage === "applying" ? current : (next.operations?.[0] ?? current)));
        }
      } else {
        setStale(true);
      }
      // A load that succeeds retires the load error it replaced; an action error stays until the next action.
      if (catalogResult && stateResult) {
        setError((current) => (current?.source === "load" ? null : current));
      }
    };
    loadRef.current = () => {
      forgetCatalog();
      return load();
    };
    // Setups an older console kept in the browser move to the host first, and
    // polling starts only after that finishes.
    void migrateReservations(request)
      .catch(() => undefined)
      .then(async () => {
        if (!active) {
          return;
        }
        const refresh = () => {
          // load() handles a request that throws itself; this only keeps a
          // bug in applying an answer from becoming an unhandled rejection.
          void load().catch(() => undefined);
        };
        // Setup observations must not wait on unrelated dashboard requests.
        timer = setInterval(() => {
          setSetupTick((n) => n + 1);
          refresh();
        }, 3000);
        refresh();
      });
    return () => {
      active = false;
      if (timer !== undefined) {
        clearInterval(timer);
      }
    };
  }, [request, migrateReservations]);

  useEffect(() => {
    if (!operation || operation.stage !== "applying") {
      return;
    }
    let active = true;
    const timer = setInterval(() => {
      void request(`/operations/${encodeURIComponent(operation.operationId)}`).then((result) => {
        if (active && result.ok) {
          setOperation((current) => ({ ...(result.data as Operation), kind: (result.data as Operation).kind ?? current?.kind }));
        }
      });
    }, 500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [operation, request]);

  useEffect(() => {
    if (!operation || operation.stage === "applying") {
      return;
    }
    let active = true;
    const ticket = beginStateRead();
    void request("/state").then((result) => {
      // An answer a later read or an action has passed changes neither the state nor the stale line.
      if (!active || !claimStateRead(ticket)) return;
      if (result.ok) {
        applyState(ticket, result.data as State);
        setStale(false);
      } else {
        setStale(true);
      }
    });
    return () => { active = false; };
  }, [operation, request]);

  const scope = { assistantReach } as const;
  const recommended = inventory ? recommendedWay(inventory, capabilities, blocks, scope) : undefined;
  const pinnedWay = inventory && pinned ? inventory.providers.find((item) => item.providerId === pinned) : undefined;
  // Once a way is selected it stays selected: if the computer can no longer run it, the page shows it blocked
  // with the reason. Moving to another way is the person's choice, never the page's.
  const way = pinnedWay ?? (pinned === null && chooseWayManually === false ? recommended : undefined);
  const wayBlocked = pinned !== null && (!way || wayUnusable(way, capabilities, blocks));
  const wayUsage = way && !wayBlocked ? pickUsage(way, capabilities) : null;
  const wayId = way?.providerId ?? pinned;
  const blockedRow = way && wayBlocked ? wayRow(way, capabilities, blocks, home, assistantName, scope) : null;
  const wayNow = way ? wayWords(way) : null;
  const wayLabel = way ? serviceName(wayNow) : undefined;
  // Read by a sign-in step already under way: it must not show or open for a way the owner has left.
  const wayIdNow = useRef<string | null>(null);
  wayIdNow.current = wayId;

  const lanPaused = host.known && Boolean(host.value.lanPaused);
  const lanPauseReason = readSameWifiPauseReason(host.known ? host.value.lanPaused : undefined);
  const mutationBlocked = busy || stale || state.starting;
  // The password is the only gate on an address reachable from the internet,
  // so nothing can be turned on until the owner has chosen one.
  const passwordMissing = platformConfirmed && passwordStatus(state) === "missing";
  const [canSetPasswordHere, setCanSetPasswordHere] = useState<boolean | null>(null);
  useEffect(() => {
    if (!passwordMissing) return;
    let current = true;
    void canOpenPasswordWindow()
      .then((available) => {
        if (current) setCanSetPasswordHere(available);
      })
      .catch(() => {
        if (current) setCanSetPasswordHere(false);
      });
    return () => {
      current = false;
    };
  }, [passwordMissing, canOpenPasswordWindow]);
  // Read by actions already under way, which can outlive the state they started in.
  const passwordMissingNow = useRef(false);
  passwordMissingNow.current = passwordMissing;
  const requirePassword = () => {
    if (passwordMissingNow.current) throw new ReachabilityFailure(publicError("owner_password_required"));
  };
  // Serialize only within the current selection. A hung superseded selection
  // must not hold up a new way; both chains retain their positive-request guards.
  function prepare(providerId: string, usage: string, isCurrent: () => boolean, attemptRequest: typeof requestReachability): Promise<Prepared> {
    const token = selection.current;
    const previous = preparing.current?.token === token ? preparing.current.tail : Promise.resolve();
    const run = previous.then(() => {
      if (!isCurrent()) throw new PreparationStopped();
      let passwordStateTicket: ReturnType<typeof beginStateRead> | null = null;
      const prepareRequest: typeof requestReachability = (path, body, options) => {
        if (path === "/state") passwordStateTicket = beginStateRead();
        return attemptRequest(path, body, options);
      };
      return prepareTurnOn(prepareRequest, { providerId, usage }, {
        isCurrent,
        mayRunActions: () => !passwordMissingNow.current,
        onPasswordMissing: () => {
          if (!isCurrent() || !passwordStateTicket || !claimStateRead(passwordStateTicket)) return;
          passwordMissingNow.current = true;
          actionEpoch.current += 1;
          setState((current) => ({ ...current, passwordSet: false }));
        },
      });
    });
    preparing.current = { token, tail: run.catch(() => undefined) };
    return run;
  }
  const phaseOf = (route: Route) => (state.lifecycle?.handle?.id === route.handle.id ? (state.lifecycle?.phase ?? null) : null);
  const unsupportedOf = (route: Route) => state.reasons[route.handle.id] === "proof_refresh_unsupported";
  // The route whose proof the app renews before its window ends: still verified
  // (or just past its window, with no check yet), not stopping, not given up on.
  // A failure holds until the host reports a newer proof for the route.
  const recheckFailedFor = (route: Route) => {
    const failure = recheckFailure[route.handle.id];
    return failure !== undefined && failure.observedAt === route.verification.observedAt;
  };
  const recheckTarget = (() => {
    for (const route of state.routes) {
      const phase = phaseOf(route);
      const delay = recheckDelay(route, phase);
      if (
        (phase === "verified" || phase === "stale") &&
        delay !== null &&
        route.cleanup.state !== "confirmed" &&
        !state.lifecycle?.stopRequested &&
        !unsupportedOf(route) &&
        !recheckFailedFor(route) &&
        !acknowledged.has(route.handle.id)
      ) {
        const until = route.verification.validUntil;
        const key = `${route.handle.id}:${route.handle.generation}:${until?.known ? until.value : ""}`;
        return { route, delay, key };
      }
    }
    return null;
  })();
  const recheckId = recheckTarget && !busy ? recheckTarget.route.handle.id : null;
  const recheckPending = (route: Route) => recheckId === route.handle.id;
  const recheckUnderWay = (route: Route) => rechecking.has(route.handle.id) || recheckPending(route);
  const shownPhase = (route: Route) => {
    const phase = phaseOf(route);
    return hasCurrentRouteProof(route) && recheckUnderWay(route) && (phase === "checking" || phase === "stale") ? "verified" : phase;
  };
  const attentionOf = (route: Route): Attention | null =>
    routeAttention(route, {
      lifecycleReason: state.lifecycle?.handle?.id === route.handle.id ? (state.lifecycle?.reason ?? null) : null,
      recheckFailed: recheckFailedFor(route),
      acknowledged: acknowledged.has(route.handle.id),
      now: Date.now(),
      lifecyclePhase: phaseOf(route),
      recheckUnderWay: recheckUnderWay(route),
      cleanupUnconfirmed:
        state.lifecycle?.handle?.id === route.handle.id &&
        state.lifecycle.cleanup === "unconfirmed" &&
        !(operation?.kind === "stop" && operation.stage === "applying") &&
        cancel !== "stopping",
    });
  const headlineOf = (route: Route) => {
    const headline = routeHeadline(route, shownPhase(route), unsupportedOf(route), attentionOf(route));
    return headline === "On" && !hasCurrentRouteProof(route) ? "Turning on" : headline;
  };
  // The carried route speaks through its own status (stayOnShown below), not through its route headline.
  const routesOff = state.routes.every((route) => route.handle.id === state.stayOn?.routeId || headlineOf(route) === "Off");
  const outcome = operation ? operationOutcome(operation) : null;
  // Preparation runs only while nothing is on or on its way. A finished
  // start waits for the next state read to show its address.
  // The address that stays on decides its own status (stay-on-status.ts); while it comes back, nothing else starts.
  const stayOnShown = stayOnWords(state.stayOn, dates);
  const idle =
    stateLoaded &&
    !stale &&
    !state.starting &&
    stayOnShown?.headline !== TURNING_ON_AGAIN &&
    stayOnShown?.headline !== "On" &&
    routesOff &&
    (!operation ||
      outcome === "did-not-turn-on" ||
      (outcome === "done" && state.routes.length > 0 && operation.kind !== "start"));
  const recoveryPending = state.recovery?.pending === true;
  const recoveryBlocked = Boolean(state.recovery?.blockedBy);
  const readyToPrepare = !lanPaused && idle && platformConfirmed && !recoveryPending && !recoveryBlocked && !passwordMissing && wayId !== null && wayUsage !== null;

  // A way that can no longer run stops whatever was under way for it: a late answer must not start it.
  useEffect(() => {
    if (wayBlocked) selection.current += 1;
  }, [wayBlocked]);

  // The first preparation pins the way it prepares; a way the person picks is pinned by the pick.
  // Set while rendering (React re-renders at once), so no render shows the way before it is pinned.
  if (readyToPrepare && wayId && pinned === null) setPinned(wayId);

  // `send` only wraps `request`; `prepRun` re-runs preparation when a review expires.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the way, its use or the review changes
  useEffect(() => {
    if (!readyToPrepare || !wayId || !wayUsage) {
      refreshing.current = null;
      return;
    }
    let active = true;
    const token = selection.current;
    const isCurrent = () => active && mounted.current && selection.current === token;
    // Every request of this attempt stops waiting when the attempt ends: at its deadline, when the way,
    // its use or the review changes, or when the card goes away. A request the host already received may
    // still take effect, so a setup this attempt sent is reconciled below by its id.
    const attempt = new AbortController();
    const attemptRequest: typeof requestReachability = (path, body, options) =>
      request(path, body, { ...options, signal: attempt.signal });
    const end = () => {
      active = false;
      attempt.abort();
    };
    // A review already on screen for this way stays while it is refreshed.
    setPrep((current) =>
      current.status === "done" && current.providerId === wayId && current.result.kind === "ready"
        ? current
        : { status: "preparing" }
    );
    // A request that never settles must not leave the page on "Checking this computer…": at the deadline this
    // attempt is cancelled, a late answer from it is ignored, and the person gets Try again.
    const deadline = setTimeout(() => {
      if (!active) return;
      end();
      selection.current += 1;
      refreshing.current = null;
      turnOnAfterCheck.current = null;
      setPrep({ status: "idle" });
      setPrepError(toDisplayError(new ReachabilityFailure(publicError("prepare_timed_out")), "action", wayLabel, "prepare"));
    }, prepareDeadlineMs);
    // Set once the host has been asked to start a setup, until the attempt's result is delivered.
    let unsettledSetup: (() => Promise<void>) | null = null;
    void prepare(wayId, wayUsage, isCurrent, attemptRequest)
      .then(async (result) => {
        if (result.kind === "sign-in") {
          // The host keeps one setup per service and returns it if one exists.
          // Positive: only while this preparation is current and the password is set.
          if (!isCurrent() || passwordMissingNow.current) throw new PreparationStopped();
          // The host keeps one setup per service, and another tab may have started it. This attempt's own id
          // goes with the request; a setup is cancelled only when the host says this attempt created it.
          const attemptId = crypto.randomUUID();
          const wanted = () => isCurrent() && !passwordMissingNow.current;
          const started = await startSetup<{ ticket: ReturnType<typeof beginStateRead>; data: State } | null>({
            attemptId,
            providerId: wayId,
            start: () =>
              send<SetupStarted>(
                "/setups",
                {
                  providerId: wayId,
                  draftId: result.draft.draftId,
                  actionId: result.action.id,
                  expectedConfigurationRevision: result.draft.configuration.revision,
                  usage: wayUsage,
                  attemptId,
                },
                attempt.signal
              ),
            readFresh: async () => {
              const ticket = beginStateRead();
              const fresh = await attemptRequest("/state");
              return fresh.ok ? { ticket, data: fresh.data as State } : null;
            },
            abandon: { ...abandonDeps(), unresolved: () => setAbandonUnresolved(true) },
            isCurrent: wanted,
            // Nobody is looking once the card is gone or another way is on screen.
            looking: () => mounted.current && wayIdNow.current === wayId,
          });
          if (started.stopped) throw new PreparationStopped();
          // Until the result reaches the person, ending this attempt settles the setup it started.
          unsettledSetup = started.abandon;
          if (started.failed) throw started.failure;
          if (!wanted()) throw new PreparationStopped();
          if (started.fresh) applyState(started.fresh.ticket, started.fresh.data);
        }
        return result;
      })
      .then((result) => {
        if (!isCurrent()) return;
        // Delivered: the setup now belongs to the setup card, which has its own way to cancel it.
        unsettledSetup = null;
        clearTimeout(deadline);
        refreshing.current = null;
        // "Check and turn on" turns on only from the ready result of its own check, never from a later one.
        if (result.kind !== "ready") turnOnAfterCheck.current = null;
        if (result.kind === "ready") {
          const before = shownReview.current;
          if (before && before.candidate.consentFactsDigest !== result.review.candidate.consentFactsDigest) {
            setChanged(changedFacts(before.candidate, result.review.candidate));
          }
          shownReview.current = result.review;
        }
        setPrep({ status: "done", providerId: wayId, result });
        setPrepError(null);
      })
      .catch((failure) => {
        if (!isCurrent()) return;
        clearTimeout(deadline);
        refreshing.current = null;
        turnOnAfterCheck.current = null;
        setPrep({ status: "idle" });
        if (failure instanceof PreparationStopped) return;
        setPrepError(toDisplayError(failure, "action", wayLabel, "prepare"));
      });
    return () => {
      end();
      clearTimeout(deadline);
      // A setup this attempt started that never reached the person is settled now: cancelled when nobody
      // looks at the way any more, kept for "Try again" when they still do.
      const settle = unsettledSetup;
      unsettledSetup = null;
      if (settle) void settle();
    };
  }, [readyToPrepare, wayId, wayUsage, prepRun, request]);

  // An expired review is replaced without a click.
  const readyReview = prep.status === "done" && prep.providerId === wayId && prep.result.kind === "ready" ? prep.result.review : null;
  useEffect(() => {
    if (!readyReview) return;
    const timer = setInterval(() => {
      if (!reviewExpired(readyReview, Date.now())) return;
      // One refresh per expired review, however long it takes.
      if (refreshing.current === readyReview.id) return;
      refreshing.current = readyReview.id;
      setPrepRun((n) => n + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [readyReview]);

  // After Turn on again: turn on once the review is ready, only when it shows the facts
  // the host recorded as approved for the route. Different facts, or no record, wait for a click.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a review becomes ready
  useEffect(() => {
    if (!readyReview || !againPending.current || busy) return;
    const { approvedDigest } = againPending.current;
    againPending.current = null;
    if (approvedDigest !== null && readyReview.candidate.consentFactsDigest === approvedDigest) {
      // The owner already confirmed Turn off and on, on facts they approved: no second question.
      void applyTurnOn(readyReview);
    } else {
      setChanged([]);
    }
  }, [readyReview, busy]);

  async function change(run: () => Promise<void>, kind: ActionKind = "turn-on") {
    if (changing.current) return;
    changing.current = true;
    actionEpoch.current += 1;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (failure) {
      setError(toDisplayError(failure, "action", wayLabel, kind));
    } finally {
      changing.current = false;
      actionEpoch.current += 1;
      setBusy(false);
    }
  }
  // The same runner, told what the owner was doing, so a failure says so.
  const turnOff = (run: () => Promise<void>) => change(run, "turn-off");
  const checkIt = (run: () => Promise<void>) => change(run, "check");
  const edit = (run: () => Promise<void>) => change(run, "change");

  // Sends the approval for the review whose facts are on screen, then applies.
  // `shown` is the review the owner saw: its digest is what is approved. If the
  // host holds a newer review of the same facts, only its id is newer.
  function turnOn(shown: Review) {
    setConfirmTurnOn(shown);
  }

  async function applyTurnOn(shown: Review) {
    const token = selection.current;
    const isCurrent = () => mounted.current && selection.current === token && wayIdNow.current === shown.candidate.providerId;
    await change(async () => {
      if (!isCurrent()) return;
      let target = shown;
      let refresh = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (refresh || reviewExpired(target, Date.now())) {
          // Stopped means the screen went away or the password is gone; the screen already says so.
          const fresh = await prepare(
            shown.candidate.providerId,
            wayUsage ?? "",
            isCurrent,
            request
          ).catch((failure) => {
            if (failure instanceof PreparationStopped) return null;
            throw failure;
          });
          if (!fresh || !isCurrent()) return;
          if (fresh.kind !== "ready") {
            setPrep({ status: "done", providerId: shown.candidate.providerId, result: fresh });
            return;
          }
          if (fresh.review.candidate.consentFactsDigest !== shown.candidate.consentFactsDigest) {
            shownReview.current = fresh.review;
            setChanged(changedFacts(shown.candidate, fresh.review.candidate));
            setPrep({ status: "done", providerId: fresh.review.candidate.providerId, result: fresh });
            return;
          }
          target = fresh.review;
        }
        if (!isCurrent()) return;
        requirePassword();
        try {
          const pending = await send<{ operationId: string }>("/operations", {
            reviewId: target.id,
            kind: "route",
            consentFactsDigest: shown.candidate.consentFactsDigest,
            acknowledgeDisconnect: true,
          });
          if (!isCurrent()) return;
          setOperation({ ...pending, kind: "start", stage: "applying", recovery: null });
          setCancel(null);
          setChanged(null);
          shownReview.current = null;
          setPrep({ status: "idle" });
          return;
        } catch (failure) {
          if (!isCurrent()) return;
          const code = failure instanceof ReachabilityFailure ? failure.detail.code : null;
          if (!(code && staleReviewCodes.has(code)) || attempt === 1) throw failure;
          // The host no longer holds that review. Get a new one and compare.
          refresh = true;
        }
      }
    });
  }
  const applyTurnOnNow = useRef<((shown: Review) => Promise<void>) | null>(null);
  // Kept current after every render, so the effect below that turns on after a check calls the latest one.
  useEffect(() => {
    applyTurnOnNow.current = applyTurnOn;
  });
  // Turning on reads the page as it is when the review becomes ready, so the effect holds the latest
  // `applyTurnOn` in a ref and runs only when a review becomes ready or the busy state changes.
  useEffect(() => {
    if (!readyReview || busy || turnOnAfterCheck.current !== readyReview.candidate.providerId) return;
    turnOnAfterCheck.current = null;
    void applyTurnOnNow.current?.(readyReview);
  }, [readyReview, busy]);
  async function allow(draft: Draft, action: Action, input: { value?: string; secret?: string }, thenTurnOn = false) {
    const token = selection.current;
    // The way the click was on: only this way may turn on from it.
    const wayAtClick = wayIdNow.current;
    await change(async () => {
      requirePassword();
      if (selection.current !== token) return;
      await runAction(send, draft, action, input);
      // Another way was picked while the action ran: that way has its own preparation, and this click approved nothing for it.
      if (selection.current !== token) return;
      // "Check and turn on": the click was the person's approval, so the review that follows is applied without a second click.
      if (thenTurnOn) turnOnAfterCheck.current = wayAtClick;
      setPrepRun((n) => n + 1);
    });
  }
  function pickWay(providerId: string) {
    // The radios are disabled while a change is in flight; this is the same rule at the handler.
    if (mutationBlocked) return;
    selection.current += 1;
    // "Check and turn on" belongs to the way it was pressed on.
    turnOnAfterCheck.current = null;
    setConfirmTurnOn(null);
    setPinned(providerId);
    setChanged(null);
    shownReview.current = null;
    setPrepError(null);
    setPrepRun((n) => n + 1);
  }
  // "Try another way" selects the next listed way this computer can run, so a way is never left selected with nothing under it.
  const anotherWay = (() => {
    if (!inventory) return undefined;
    const { featured, more } = wayList(inventory, capabilities, { blocks, home, assistantReach });
    return [...featured, ...more].find((row) => row.usable && row.providerId !== wayId);
  })();
  function chooseAnotherWay() {
    if (anotherWay) pickWay(anotherWay.providerId);
  }
  async function stopOperation(current: Operation) {
    setCancel("stopping");
    await change(async () => {
      try {
        const route = await send<Route>(`/operations/${encodeURIComponent(current.operationId)}/reconcile`, {
          action: "stop",
          acknowledgeDisconnect: true,
        });
        if (route.cleanup.state === "confirmed") {
          setCancel(null);
          setOperation(null);
          setPrepRun((n) => n + 1);
        } else {
          setCancel("unconfirmed");
        }
      } catch (failure) {
        setCancel("unconfirmed");
        throw failure;
      }
    }, "turn-off");
  }
  // Renews the proof before its window ends, with no click and no status change.
  // One read of /state under the same guard as a poll: its answer is applied only while the card is
  // mounted, no later read has landed and no action has started or ended since. Both rechecks use it.
  async function readStateFenced(ticket = beginStateRead()) {
    const read = await request("/state");
    const applied = read.ok && applyState(ticket, read.data as State);
    return { read, applied };
  }
  async function runRecheck(id: string, generation: number): Promise<CheckOutcome> {
    setRechecking((current) => new Set(current).add(id));
    try {
      const result = await request(`/routes/${encodeURIComponent(id)}/check`, { generation });
      if (!result.ok) return { ok: false, code: result.code };
      const checked = result.data as Route;
      await readStateFenced();
      if (!routeCheckPassed(checked)) {
        return { ok: false, code: publicError("verification_failed").code };
      }
      return { ok: true };
    } finally {
      setRechecking((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }
  // One loop for the page: each finished check schedules the next, and two
  // failures in a row end it with a message for the owner.
  const runRecheckRef = useRef(runRecheck);
  runRecheckRef.current = runRecheck;
  const recheckLoop = useRef<ReturnType<typeof createRecheckLoop> | null>(null);
  if (recheckLoop.current === null) {
    recheckLoop.current = createRecheckLoop({
      run: (target) => runRecheckRef.current(target.id, target.generation),
      giveUp: (id, code) => {
        if (!mounted.current) return;
        const route = stateNow.current.routes.find((item) => item.handle.id === id);
        setRecheckFailure((current) => ({ ...current, [id]: { code, observedAt: route?.verification.observedAt ?? null } }));
      },
      now: () => Date.now(),
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    });
  }
  useEffect(() => () => recheckLoop.current?.stop(), []);
  const recheckGeneration = recheckTarget?.route.handle.generation ?? 0;
  const recheckWindow = recheckTarget?.key ?? "";
  const recheckWait = recheckTarget?.delay ?? 0;
  useEffect(() => {
    recheckLoop.current?.track(
      recheckId === null ? null : { id: recheckId, generation: recheckGeneration, key: recheckWindow, delay: recheckWait }
    );
  }, [recheckId, recheckGeneration, recheckWindow, recheckWait]);

  // `accepted` runs only once the host has accepted the stop. A refused stop
  // leaves the route where it was, still needing the owner and still re-checked.
  async function stopRoute(route: Route, accepted: () => void, farAway = false) {
    // A stop is already under way; a second click starts nothing.
    if (changing.current) return;
    setStopUnconfirmed(null);
    // Said before the request: the tunnel may close before a reply comes back.
    if (farAway) setClosingPage(true);
    await turnOff(async () => {
      let pending: { operationId: string };
      try {
        pending = await send<{ operationId: string }>(`/routes/${encodeURIComponent(route.handle.id)}/stop`, {
          generation: route.handle.generation,
          acknowledgeDisconnect: true,
        });
      } catch (failure) {
        setClosingPage(false);
        // From far away, a request that dies because the address closed may be the expected end, but
        // nothing here proves it: the host sent no answer. Say so and offer a read of the host.
        if (farAway && !(failure instanceof ReachabilityFailure)) {
          setStopUnconfirmed({ routeId: route.handle.id, checked: "none" });
          return;
        }
        throw failure;
      }
      accepted();
      // The reply came back, so this page is still here to show the result.
      setClosingPage(false);
      setAcknowledged((current) => new Set(current).add(route.handle.id));
      setOperation({ ...pending, kind: "stop", stage: "applying", recovery: null });
    });
  }
  // Reads the host once. Only a read: it sends no stop, so it cannot change the route.
  const [checkingStop, setCheckingStop] = useState(false);
  async function checkStop() {
    const notice = stopUnconfirmed;
    if (!notice || checkingStop) return;
    setCheckingStop(true);
    // The answer belongs to the notice that was on screen when Check again was pressed. A newer stop
    // clears or replaces that notice, so a late answer changes nothing.
    const record = (checked: "still-on" | "no-answer") => {
      const at = Date.now();
      const checkedWhen = relativeTime(at, { now: at, ...dates });
      setStopUnconfirmed((current) => (current === notice ? { ...notice, checked, checkedWhen } : current));
    };
    const ticket = beginStateRead();
    try {
      const { read, applied } = await readStateFenced(ticket);
      if (!mounted.current) return;
      if (!read.ok && claimStateRead(ticket)) record("no-answer");
      else if (applied) record("still-on");
    } catch {
      if (claimStateRead(ticket)) record("no-answer");
    } finally {
      if (mounted.current) setCheckingStop(false);
    }
  }
  // Stop actions always ask first; the message explains whether this page will close.
  function requestStop(route: Route, again: boolean) {
    setConfirmStop({ route, again, farAway: isOpenThroughRoute(window.location.origin, route.origin) });
  }
  function turnOffRoute(route: Route, farAway = false) {
    return stopRoute(
      route,
      () => {
        setSeenAddress(null);
        againPending.current = null;
      },
      farAway
    );
  }
  // Turn off, then turn on again on the facts the host recorded as approved for this route.
  // If they changed, or the host has no record, the owner reviews and clicks.
  function turnOnAgain(route: Route, farAway = false) {
    return stopRoute(
      route,
      () => {
        setSeenAddress(route.origin ? { origin: route.origin, changed: false } : null);
        againPending.current = { approvedDigest: route.approvedConsentFactsDigest };
      },
      farAway
    );
  }
  // Same operation id: the host checks the route it already has and starts nothing new.
  async function retryOperation(current: Operation) {
    await checkIt(async () => {
      await send(`/operations/${encodeURIComponent(current.operationId)}/reconcile`, {
        action: "check",
        acknowledgeDisconnect: true,
      });
      const ticket = beginStateRead();
      const [operationResult, stateResult] = await Promise.all([
        request(`/operations/${encodeURIComponent(current.operationId)}`),
        request("/state"),
      ]);
      if (operationResult.ok) {
        setOperation({ ...(operationResult.data as Operation), kind: (operationResult.data as Operation).kind ?? current.kind });
      }
      if (stateResult.ok) applyState(ticket, stateResult.data as State);
    });
  }

  // After it failed or after Cancel: Off and a fresh review, once the owner asks.
  function startOver() {
    setOperation(null);
    setCancel(null);
    setPrepRun((n) => n + 1);
  }

  // After the desktop restarts for a new password it reopens this page with
  // the password fragment. Read it after mount (the server render cannot see it),
  // bring the card into view, remember it once, then clear the fragment. A plain
  // #remote-access link only scrolls here; it does not mean a password was saved.
  const sectionRef = useRef<HTMLElement>(null);
  const { openWindow } = usePasswordWindow(openPasswordWindow, () => sectionRef.current?.scrollIntoView?.());
  async function setPassword() {
    // The native shell reads this address before it restarts, so the card is
    // reopened afterwards.
    await change(async () => {
      const result = await openWindow();
      if (!result.ok) throw new ReachabilityFailure(publicError("owner_password_required", result.message, "change"));
    }, "change");
  }
  async function turnOffPausedLan(showWays: boolean) {
    if (!host.known || !host.value.lanPaused) return;
    await turnOff(async () => {
      if (showWays) {
        // Record view-only intent before writing Off: the desktop can restart
        // the page before this request returns, including when the reply is lost.
        const url = new URL(window.location.href);
        url.searchParams.set(CHOOSE_REMOTE_ACCESS_WAY, "1");
        window.history.replaceState(window.history.state, "", url);
        selection.current += 1;
        turnOnAfterCheck.current = null;
        shownReview.current = null;
        setPinned(null);
        setPrep({ status: "idle" });
        setPrepError(null);
        setChanged(null);
        setChoseWayManuallyHere(true);
      }
      const updated = await send<HostSettings>("/host-settings", {
        expectedRevision: host.value.revision,
        mode: "off",
        port: null,
        acknowledgeDisconnect: true,
      });
      setHost({ known: true, value: updated });
    });
  }

  async function savePort() {
    if (!host.known) return;
    await edit(async () => {
      const value = port.trim() === "" ? null : Number(port);
      if (value !== null && (!Number.isInteger(value) || value < 1 || value > 65_535)) {
        throw new ReachabilityFailure(publicError("invalid_input", "Enter a port between 1 and 65535.", "change"));
      }
      const updated = await send<HostSettings>("/host-settings", {
        expectedRevision: host.value.revision,
        mode: host.value.mode,
        port: value,
        acknowledgeDisconnect: true,
      });
      setHost({ known: true, value: updated });
      setConfirmPortSave(false);
    });
  }
  // A route turned off and replaced is history: the newest one is the card.
  // One the owner turned off shows its Off card once, right after the stop, and
  // a reload shows the start card. A route that ended with no owner stop stays.
  const carriedRouteId = state.stayOn?.routeId ?? null;
  const visibleRoutes = listedRoutes(state.routes, [...acknowledged], (route) => headlineOf(route) !== "Off")
    .filter((route) => route.handle.id !== carriedRouteId || stayOnShown?.headline === "On");
  const onOrigin =
    visibleRoutes.find(
      (route) => route.origin !== null && headlineOf(route) === "On" && route.cleanup.state !== "confirmed"
    )?.origin ?? null;
  useEffect(() => {
    if (onOrigin === null) {
      return;
    }
    setSeenAddress((current) =>
      current?.origin === onOrigin ? current : { origin: onOrigin, changed: current !== null }
    );
  }, [onOrigin]);
  // Until the effect above records a new address, a different one already counts as changed.
  const addressChanged =
    onOrigin !== null && seenAddress !== null && (seenAddress.origin !== onOrigin || seenAddress.changed);
  // What the buttons on an error do. None of them reload the page.
  const refresh = () => {
    setError(null);
    setPrepError(null);
    void loadRef.current?.();
    setPrepRun((n) => n + 1);
  };
  const checkEarlierAddresses = async () => {
    if (checkingEarlier) return;
    setCheckingEarlier(true);
    setError(null);
    try {
      await send("/recovery/check", {});
      refresh();
    } catch (failure) {
      setError(toDisplayError(failure, "action", undefined, "check"));
    } finally {
      setCheckingEarlier(false);
    }
  };
  const recover: Recover = {
    request,
    onTryAgain: refresh,
    onRefresh: refresh,
    ...(restart && canRestartDesktop(restart) ? { onRestart: () => restartDataConnect(restart.launchId) } : {}),
    ...(anotherWay
      ? {
          onTryAnotherWay: () => {
            setError(null);
            chooseAnotherWay();
          },
        }
      : {}),
  };
  const desktopControlsAbsent = !host.known && host.reason === "host-supervisor-unavailable";
  const hostReasonShown = !host.known && host.reason !== "loading" && !desktopControlsAbsent;
  const localOnly = !desktopControlsAbsent && !(state.lifecycle?.confinement?.known && state.lifecycle.confinement.value === false);
  const firstAddress = desktopControlsAbsent && state.hasAddressHistory === false && !state.starting && !operation;
  const earlierAddress = state.hasAddressHistory === true;
  // The server read its records and found no address ever set up. A startup check that did not finish
  // then has nothing to be about: the page runs it itself and says only Off and the way to turn on.
  const neverSetUp = state.hasAddressHistory === false && !state.starting && !operation && state.routes.length === 0;
  const addressWarning = recoveryPending
    ? earlierAddress
      ? "Checking addresses from before the restart. An earlier address may still work."
      : "Checking whether remote access can start."
    : recoveryBlocked && neverSetUp
      ? null
      : recoveryBlocked
      ? earlierAddress
        ? "An earlier address may still work. Check remote access before starting another route."
        : recoveryBlockedWords(state.recovery?.blockedBy ?? null)
      : journalUnreadableWarning(state.journalUnreadable, state.journalScan);
  const cleanupUnconfirmed = state.lifecycle?.cleanup === "unconfirmed" &&
    (state.lifecycle.reason !== "unknown-possibly-live" || state.lifecycle.handle !== null);
  const possiblyLive = cleanupUnconfirmed || (earlierAddress && Boolean(addressWarning)) ||
    (state.journalUnreadable ?? 0) > 0;
  const permissionsBlocked = (error ?? prepError)?.code === "unsafe_state_path";
  // Under the list when the list is on screen, so the selected way always has its block there; else where it always was.
  const actionAreaShown = !lanPaused && idle && (!passwordMissing || chooseWayManually === true) && !(operation && outcome === "did-not-turn-on");
  const recoveryBlock = recoveryPending || recoveryBlocked;
  const recoveryNotice = (
    <>
      {addressWarning && (!permissionsBlocked || possiblyLive) ? <p className="rr-g-text-body text-muted-foreground" role="status">{addressWarning}</p> : null}
      {!permissionsBlocked && !neverSetUp && state.recovery?.actions.includes("check") ? (
        <Button tone="filled" disabled={checkingEarlier || busy} onClick={() => void checkEarlierAddresses()}>{earlierAddress ? "Check earlier addresses" : "Check remote access"}</Button>
      ) : null}
    </>
  );
  const autoCheck = Boolean(inventory) && neverSetUp && recoveryBlocked && !permissionsBlocked && state.recovery?.actions.includes("check") === true && !checkingEarlier && !error;
  // When the last automatic check ran. A check that leaves the startup check unfinished is run again on a
  // later poll, at most every AUTO_CHECK_RETRY_MS, since the page offers no button for it on such an install.
  const autoCheckedAt = useRef<number | null>(null);
  useEffect(() => {
    if (!autoCheck) return;
    const now = Date.now();
    if (autoCheckedAt.current !== null && now - autoCheckedAt.current < AUTO_CHECK_RETRY_MS) return;
    autoCheckedAt.current = now;
    void checkEarlierAddresses();
  });
  const showOffStatus = !firstAddress && (possiblyLive || !addressWarning);
  const checkingInventory = !inventory && !error && !stale;
  const checkingComputer = <p className="rr-g-text-body text-muted-foreground" role="status">Checking this computer…</p>;
  const serviceLabel = wayLabel ?? "the service";
  const done = prep.status === "done" && prep.providerId === wayId && wayUsage !== null ? prep.result : null;
  const content = (
    <DiagnosticsContext.Provider value={{ appVersion, technical }}>
    {/* The page's Section already names this card; no second heading here. */}
    <section aria-label="Remote access" className="grid gap-4" ref={sectionRef}>
      {technical ? null : <>
      {confirmStop ? (
        <div aria-label="Turn off remote access" aria-modal="true" className="grid gap-3 rounded-xl border p-4" role="alertdialog">
          <p className="rr-g-text-body font-medium">
            {isOpenThroughRoute(window.location.origin, confirmStop.route.origin)
              ? "You're using this address now. Turning it off will close this page."
              : "Turning off remote access will make this address stop working."}
          </p>
          <div className="flex flex-wrap gap-3">
            <Button tone="filled"
              onClick={() => {
                const { route, again, farAway } = confirmStop;
                setConfirmStop(null);
                void (again ? turnOnAgain(route, farAway) : turnOffRoute(route, farAway));
              }}
              type="button"
            >
              {confirmStop.again ? "Turn off and on" : "Turn off"}
            </Button>
            <Button tone="outlined" onClick={() => setConfirmStop(null)} type="button">
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {confirmTurnOn ? (
        <div aria-label="Turn on remote access" aria-modal="true" className="grid gap-3 rounded-xl border p-4" role="alertdialog">
          <p className="rr-g-text-body">Turning on remote access may interrupt this page while DataConnect updates the address.</p>
          <div className="flex flex-wrap gap-3">
            <Button tone="filled"
              disabled={busy}
              onClick={() => {
                const review = confirmTurnOn;
                setConfirmTurnOn(null);
                void applyTurnOn(review);
              }}
              type="button"
            >
              Continue turning on
            </Button>
            <Button tone="outlined" disabled={busy} onClick={() => setConfirmTurnOn(null)} type="button">
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {closingPage ? <p className="rr-g-text-body" role="status">Turning off… this page will stop working in a moment.</p> : null}
      {stopUnconfirmed && state.routes.some((item) => item.handle.id === stopUnconfirmed.routeId && headlineOf(item) !== "Off") ? (
        <div className="grid gap-2 rounded-xl border p-4" role="status">
          <p className="rr-g-text-body">
            {stopUnconfirmed.checked === "still-on"
              ? `Checked ${stopUnconfirmed.checkedWhen}: remote access is still on. Turn it off again below.`
              : stopUnconfirmed.checked === "no-answer"
                ? "We couldn't reach the host to check. Remote access may still be on."
                : "We couldn't confirm that remote access turned off. It may still be on. If this page stops loading, that does not show it is off: check again from this computer."}
          </p>
          <div className="flex flex-wrap gap-3">
            <Button tone="outlined" disabled={checkingStop} onClick={() => void checkStop()} type="button">
              Check again
            </Button>
          </div>
        </div>
      ) : null}
      {passwordMissing && canSetPasswordHere === true ? (
        <div className="grid gap-2 border-y border-border/70 py-3">
          <h3 className="pdpp-label">Choose your own password for remote access</h3>
          <p className="rr-g-text-body max-w-prose">
            DataConnect made a password for you. To turn on remote access, choose your own password first.
          </p>
          <div className="flex flex-wrap gap-3">
            <Button tone="filled" disabled={busy || stale} onClick={() => void setPassword()} type="button">
              Choose a password
            </Button>
          </div>
        </div>
      ) : passwordMissing && canSetPasswordHere === false ? (
        <p className="rr-g-text-body">Set a password from the DataConnect app on the computer that runs it.</p>
      ) : passwordMissing ? (
        <p className="rr-g-text-body text-muted-foreground" role="status">Checking where you can set a password…</p>
      ) : null}
      {way?.detection && state.hasAddressHistory !== false ? <p role="status">
        {way.detection.checkedAt ? `Checked at ${formatLocalTime(way.detection.checkedAt, dates)}.${way.detection.fresh ? "" : " Check again."}` : "Not checked yet."}
      </p> : null}
      <RecoveryContext.Provider value={recover}>
        {error ? <ErrorNotice error={noAnswer ? { ...error, serverMessage: [error.serverMessage, diagnosticsText(noAnswer, appVersion, dates)].filter(Boolean).join("\n") } : error} /> : null}
      </RecoveryContext.Provider>
      {stale && !error ? (
        <div className="grid gap-1" role="status">
          <p className="rr-g-text-body text-muted-foreground">
            {noAnswer
              ? "Can't reach DataConnect's background service. Changes are paused."
              : "Changes are paused until remote access can be checked."}
          </p>
          {noAnswer ? (
            <Diagnostics>
              <pre className="whitespace-pre-wrap break-words">{diagnosticsText(noAnswer, appVersion, dates)}</pre>
            </Diagnostics>
          ) : null}
        </div>
      ) : null}
      {hostReasonShown && !error ? <p className="rr-g-text-body text-muted-foreground" role="status">{ERROR_MESSAGES.host_supervisor_unavailable}</p> : null}
      {cleanupUnconfirmed && visibleRoutes.length === 0 ? (
        <p className="rr-g-text-body text-muted-foreground" role="status">{CLEANUP_UNCONFIRMED}</p>
      ) : null}
      {checkingInventory ? (
        <BoundedLoading>{checkingComputer}</BoundedLoading>
      ) : !inventory && !error && stale ? (
        <p className="rr-g-text-body text-muted-foreground" role="status">Remote access can't start on this computer.</p>
      ) : null}
      {inventory?.providers.map(provider => provider.configuration.known === false ? (
        <EarlierSetupCard key={provider.providerId} provider={provider} migration={provider.configuration.migration} request={request} disabled={mutationBlocked} onChange={refresh} />
      ) : null)}
      {firstAddress ? <Text as="p" role="status" size="small" weight="medium">This server has no address yet.</Text> : null}
      {!(recoveryBlock && actionAreaShown) ? recoveryNotice : null}
      {lanPaused ? (
        <div className="rr-g-stack">
          <SameWifiPausedNotice reason={lanPauseReason} />
          <div className="rr-g-buttons">
            <Button tone="outlined" disabled={mutationBlocked} onClick={() => void turnOffPausedLan(false)} type="button">
              Turn off
            </Button>
            <Button tone="outlined" disabled={mutationBlocked} onClick={() => void turnOffPausedLan(true)} type="button">
              Choose another way
            </Button>
          </div>
        </div>
      ) : null}
      {showOffStatus && !lanPaused && !chooseWayManually && idle && passwordMissing && visibleRoutes.length === 0 && !operation ? (
        <OffStatusRow localOnly={localOnly} possiblyLive={possiblyLive} />
      ) : null}
      {actionAreaShown ? (
        <section aria-label="Turn on remote access" className="grid gap-4">
          {showOffStatus && visibleRoutes.length === 0 && !operation && reservations.length === 0 ? <OffStatusRow localOnly={localOnly} possiblyLive={possiblyLive} /> : null}
          <div className="grid gap-4">
            {unsupportedPlatform !== null || platformUnknown ? <PlatformNotice platform={unsupportedPlatform} /> : <>
            <p className="rr-g-text-body text-muted-foreground">Choose whether to use DataConnect from your phone or with {assistantName ?? "an app"}.</p>
            {inventory && assistantReach === "internet" && !recommended && pinned === null ? (
              <p className="rr-g-text-body" role="status">{stableAddressNeeded(assistantName ?? "Your assistant", lastingWayToSetUp(inventory, capabilities, { blocks, home, assistant: assistantName }))}</p>
            ) : null}
            {inventory ? <WaysList assistant={assistantName} assistantReach={assistantReach} home={home} inventory={inventory} capabilities={capabilities} blocks={blocks} disabled={mutationBlocked || recoveryPending || recoveryBlocked} pickedId={wayId} onPick={pickWay} /> : null}
            {/* The selected way's one action, or the reason it has none. Nothing else may sit here empty. */}
            <div className="grid gap-4" data-way-action="">
              {recoveryBlock ? recoveryNotice : null}
              {abandonUnresolved ? (
                <section aria-label="Setup not confirmed cancelled" className="rr-g-stack">
                  <p className="rr-g-text-body" role="alert">DataConnect could not confirm the setup was cancelled.</p>
                  <Button tone="outlined" onClick={() => void settlePending()} type="button">
                    Try again
                  </Button>
                </section>
              ) : null}
              {!done && !prepError ? (
                readyToPrepare ? checkingComputer
                  : !checkingInventory && !capabilitiesRead ? <BoundedLoading>{checkingComputer}</BoundedLoading> : null
              ) : null}
              <RecoveryContext.Provider value={recover}>
                {prepError && !error ? <ErrorNotice action="prepare" error={prepError} /> : null}
              </RecoveryContext.Provider>
              {done?.kind === "allow" && isOriginInput(done) ? (
                <OriginForm
                  action={done.action}
                  busy={mutationBlocked}
                  draft={done.draft}
                  onAllow={(action, input) => allow(done.draft, action, input, true)}
                  onRetry={refresh}
                />
              ) : done?.kind === "allow" ? (
                <AllowCard
                  action={done.action}
                  busy={mutationBlocked}
                  draft={done.draft}
                  onAllow={(action, input) => allow(done.draft, action, input)}
                  onRetry={refresh}
                  {...(anotherWay ? { onOther: chooseAnotherWay } : {})}
                />
              ) : null}
              {done?.kind === "sign-in" && !reservations.some((item) => item.providerId === wayId) ? (
                // A step the page cannot show as a sign-in: never a blank card.
                <section aria-label="Turn on" className="grid gap-3 border-y border-border/70 py-3">
                  <p className="rr-g-text-body" role="status">{SERVICE_DETAILS}</p>
                  <div className="flex flex-wrap gap-3">
                    <Button tone="filled" disabled={busy} onClick={refresh} type="button">
                      Try again
                    </Button>
                  </div>
                </section>
              ) : null}
              {done?.kind === "ready" ? (
                <TurnOnCard
                  busy={mutationBlocked}
                  changed={changed}
                  key={done.review.id}
                  onTurnOn={(review) => turnOn(review)}
                  review={done.review}
                  steps={done.steps}
                  words={wayNow}
                />
              ) : null}
              {wayId && wayUsage === null ? <BlockedWay link={blockedRow?.missing?.link} reason={blockedRow?.missing?.text} title={blockedRow?.title || "The way you chose"} /> : null}
            </div>
            </>}
          </div>
        </section>
      ) : null}
      {reservations.map((reservation) => (
        <ProviderSetup
          acknowledgeDisconnect
          disabled={mutationBlocked || passwordMissing}
          isCurrentWay={() => wayIdNow.current === reservation.providerId}
          key={reservation.operationId}
          pollTick={setupTick}
          reservation={reservation}
          request={request}
          onReadiness={() => undefined}
          onChange={async (view, mutation) => {
            // A finished or changed setup moves the chain on.
            if (view.scope.providerId === "tailscale-funnel") {
              const policy = view.state === "blocked" && view.nextAction?.id === funnelPolicyActionId;
              setBlocks((current) => {
                if (!policy) {
                  if (!("tailscale-funnel" in current)) return current;
                  const { "tailscale-funnel": _gone, ...rest } = current;
                  return rest;
                }
                return { ...current, "tailscale-funnel": funnelPolicyBlock(view.nextAction?.href) };
              });
            }
            const mark = `${view.operationId}:${view.revision}:${view.state}`;
            if ((mutation || view.state === "complete") && seenSetup.current !== mark) {
              seenSetup.current = mark;
              setPrepRun((n) => n + 1);
            }
          }}
        />
      ))}
      {operation && operation.kind === "stop" && outcome === "turning-on" ? (
        <p className="rr-g-text-body" role="status">Turning off…</p>
      ) : null}
      {operation && operation.kind !== "stop" && cancel === "stopping" ? <p className="rr-g-text-body" role="status">Turning off…</p> : null}
      {operation && operation.kind !== "stop" && cancel === null && outcome === "turning-on" ? (
        <TurningOnChecklist
          busy={busy}
          onCancel={() => void stopOperation(operation)}
          service={serviceLabel}
          step={checklistStep(state.lifecycle?.phase ?? null)}
        />
      ) : null}
      {operation && (cancel === "unconfirmed" || (cancel === null && outcome === "needs-action")) ? (
        <section aria-label={NEEDS_YOU} className="grid gap-3 border-y border-border/70 py-3">
          <h3 className="pdpp-label text-attention">
            {NEEDS_YOU}
          </h3>
          <p className="rr-g-text-body" role="status">
            {cancel === "unconfirmed"
              ? "Couldn't confirm remote access is off. This address may still work. Check and turn it off."
              : "We lost track of the address. It may still be on. Turn it off to be sure."}
          </p>
          {cancel === null && operation.failureCode ? <p className="rr-g-text-body">{publicError(operation.failureCode).message}</p> : null}
          {cancel === null && operation.recovery ? <p className="rr-g-text-body">{publicError(operation.recovery.reason).message}</p> : null}
          <div className="flex flex-wrap gap-3">
            <Button tone="filled"
              disabled={busy || (cancel === null && operation.recovery !== null && !operation.recovery.available)}
              onClick={() => void stopOperation(operation)}
              type="button"
            >
              {operation.stage === "unknown-possibly-live" && cancel === null ? "Turn off" : "Check and turn off"}
            </Button>
            {cancel === null && operation.recovery?.available ? (
              <Button tone="outlined" disabled={busy} onClick={() => void retryOperation(operation)} type="button">
                Try again
              </Button>
            ) : null}
          </div>
          {operation.failureCode || operation.recovery ? (
            <Diagnostics>
              <OperationCodes failureCode={operation.failureCode} recoveryReason={operation.recovery?.reason} />
            </Diagnostics>
          ) : null}
        </section>
      ) : null}
      {operation && operation.kind !== "stop" && cancel === null && outcome === "did-not-turn-on" ? (
        <section aria-label="Did not turn on" className="grid gap-3 border-y border-border/70 py-3">
          <h3 className="pdpp-label">Remote access did not turn on</h3>
          {operation.failureCode ? <p className="rr-g-text-body text-destructive" role="status">{publicError(operation.failureCode).message}</p> : null}
          <div className="flex flex-wrap gap-3">
            <Button tone="filled" disabled={busy} onClick={startOver} type="button">
              Try again
            </Button>
          </div>
          <Diagnostics label="Details for support">{operation.failureCode ? <p>Code: {operation.failureCode}</p> : null}</Diagnostics>
        </section>
      ) : null}
      {runtimeReview ? (
        <RuntimeRouteConsentCard
          busy={busy}
          onApprove={(approval) =>
            void edit(async () => {
              await send(`/routes/${encodeURIComponent(runtimeReview.routeId)}/approve`, {
                generation: runtimeReview.generation,
                ...approval,
              });
              setRuntimeReview(null);
            })
          }
          review={runtimeReview.snapshot}
        />
      ) : null}
      <section aria-label="Your address" className="grid gap-4">
        {stayOnShown && stayOnShown.headline !== "On" ? <StayOnNoticeView showAction={false} status={state.stayOn ?? null} /> : null}
        {visibleRoutes.map((route) => {
          const unsupportedRefresh = unsupportedOf(route);
          const phase = phaseOf(route);
          const attention = attentionOf(route);
          // The way the route runs through, from the provider that created it — never the way
          // the catalog happens to select now.
          const routeProvider = route.providerId != null ? inventory?.providers.find((item) => item.providerId === route.providerId) : undefined;
          const headline = headlineOf(route);
          const sentence = attention === "cleanup-unconfirmed" ? null : routeSentence(route, headline, dates);
          const now = Date.now();
          const { shown: knownFacts, unknown: unknownFacts } = splitFacts(route.facts);
          const detailsBody = (
            <>
              <RouteAddressDetails
                asked={route.hostConfiguration.target}
                authority={route.binding.authority}
                inUse={route.binding.target}
                stoppedLocally={Boolean(
                  state.lifecycle?.stopRequested && state.lifecycle.confinement.known && state.lifecycle.confinement.value
                )}
              />
              <p>Cleanup: <ValueReading value={route.cleanup.state} /></p>
              {/* The cleanup advice is for support only: the card's own sentence says what to do. */}
              {route.cleanup.nextAction ? (
                <p className="whitespace-pre-wrap break-words">
                  {`Cleanup advice: ${plain(route.cleanup.nextAction.label)}${route.cleanup.nextAction.supportCode ? ` (support code: ${route.cleanup.nextAction.supportCode})` : ""}`}
                </p>
              ) : null}
              <p>
                Lifecycle: {phase ?? "none"} · route{" "}
                {route.routeState}
              </p>
              <ConsentFacts facts={knownFacts} providerId={route.providerId} />
              <UnknownFactsCount count={unknownFacts} service={serviceLabel} />
              {/* What the relay library wrote about the cause is for support only: the card says its own sentence. */}
              {route.binding.remedy ? (
                <>
                  <p>Service advice: {route.binding.remedy.label}</p>
                  <p className="whitespace-pre-wrap break-words">
                    {route.binding.remedy.instructions ?? route.binding.remedy.help ?? route.binding.remedy.disclosure.text}
                  </p>
                </>
              ) : null}
            </>
          );
          const details = <Diagnostics label={`Details · everything ${serviceLabel} tells us about this connection`}>{detailsBody}</Diagnostics>;
          if (headline === "On" && route.cleanup.state !== "confirmed") {
            const onRow = routeProvider ? wayRow(routeProvider, capabilities, blocks) : null;
            const onWay = routeProvider && onRow?.title
              ? {
                  title: plain(onRow.title),
                  provider: serviceName(wayWords(routeProvider)),
                  reach: routeProvider.reach,
                  portNote: onRow.portNote,
                }
              : null;
            return (
              <Fragment key={route.handle.id}>
              <OnCard
                addressChanged={addressChanged && route.origin === onOrigin}
                busy={busy}
                now={now}
                onTurnOff={() => requestStop(route, false)}
                route={route}
                synthetic={state.evidenceSource === "synthetic"}
                way={onWay}
              >
                <Diagnostics technicalOnly={!hostReasonShown} label="Connection diagnostics" note={`What we checked, and everything ${routeProvider ? serviceName(wayWords(routeProvider)) : serviceLabel} reports`}>
                  {detailsBody}
                </Diagnostics>
              </OnCard>
              <DifferentWay busy={busy} onTurnOff={() => requestStop(route, false)} />
              {route.handle.id === carriedRouteId ? <StayOnNoticeView showAction={false} status={state.stayOn ?? null} /> : null}
              {route.handle.id !== carriedRouteId && (route.handle.kind === "session" || route.handle.kind === "attached") ? (
                <p className="rr-g-text-body text-muted-foreground">{DOES_NOT_COME_BACK}</p>
              ) : null}
              </Fragment>
            );
          }
          const cardProof = (attention === "cleanup-unconfirmed" || route.cleanup.state === "unconfirmed") ? null : routeCardProofLine(route, now, { synthetic: state.evidenceSource === "synthetic", ...dates });
          const needsOwner = headline === NEEDS_YOU;
          const routeWithWay = { ...route, addressStability: routeProvider?.addressStability };
          const actionSentence = needsActionSentence(routeWithWay, { headline, attention, proofRefreshUnsupported: unsupportedRefresh, lifecyclePhase: phase });
          // The sentence already says to turn it on again: a check of the same address cannot help.
          // A route waiting for approval has neither button: Review changes is its one step.
          const turnOnAgainShown = needsOwner && route.cleanup.state !== "unconfirmed" && phase !== "review";
          return (
          <div className="grid gap-2 border-y border-border/70 py-3" key={route.handle.id}>
            <h3 className={`rr-g-text-body font-medium ${needsOwner ? "text-attention" : "text-foreground"}`}>
              {headline}
            </h3>
            {sentence ? <p className="rr-g-text-body" role="status">{sentence}</p> : null}
            {attention ? <p className="rr-g-text-body text-muted-foreground" role="status">{attentionSentence(attention, routeWithWay, serviceLabel, dates)}</p> : null}
            {unsupportedRefresh ? <p className="rr-g-text-body text-muted-foreground" role="status">{ERROR_MESSAGES.proof_refresh_unsupported}</p> : null}
            {actionSentence ? <p className="rr-g-text-body text-muted-foreground" role="status">{actionSentence}</p> : null}
            {headline === "Turning on" && route.cleanup.state !== "unconfirmed" ? <p className="rr-g-text-body text-muted-foreground" role="status">{CHECKING_LINE}</p> : null}
            <p className="pdpp-caption break-words">Your address: {route.origin ?? "Not available yet"}</p>
            {cardProof ? <p className="pdpp-caption">{cardProof}</p> : null}
            {route.cleanup.state !== "confirmed" || attention ? <div className="flex flex-wrap gap-3">
              {turnOnAgainShown ? (
                <Button tone="filled" disabled={busy} onClick={() => requestStop(route, true)} type="button">
                  {unsupportedRefresh ? "Turn off and on" : "Turn on again"}
                </Button>
              ) : null}
              {state.lifecycle?.phase === "review" && !unsupportedRefresh && !attention ? (
                <Button tone="outlined"
                  disabled={busy}
                  onClick={() =>
                    void edit(async () => {
                      const snapshot = await send<ReturnType<typeof projectRuntimeReview>>(
                        `/routes/${encodeURIComponent(route.handle.id)}/review`,
                        { generation: route.handle.generation }
                      );
                      setRuntimeReview({ routeId: route.handle.id, generation: route.handle.generation, snapshot });
                    })
                  }
                  type="button"
                >
                  Review changes
                </Button>
              ) : null}
              {!state.lifecycle?.stopRequested && !unsupportedRefresh && !attention && !turnOnAgainShown && phase !== "review" ? (
                <Button tone="outlined"
                  disabled={busy}
                  onClick={() =>
                    void checkIt(async () => {
                      await send(`/routes/${encodeURIComponent(route.handle.id)}/check`, {
                        generation: route.handle.generation,
                      });
                    })
                  }
                  type="button"
                >
                  Check again
                </Button>
              ) : null}
              <Button tone="outlined" disabled={busy} onClick={() => requestStop(route, false)} type="button">
                {attention === "cleanup-unconfirmed" ? "Turn off" : route.cleanup.state === "unconfirmed" ? "Try again" : "Turn off"}
              </Button>
            </div> : null}
            {details}
          </div>
          );
        })}
      </section>
      </>}
      {technical && error ? <RecoveryContext.Provider value={recover}><ErrorNotice error={error} /></RecoveryContext.Provider> : null}
      {technical ? <Diagnostics label="Remote access details">
        <RemoteAccessFiles request={request} />
        {Object.entries(capabilities).map(([id, observation]) => (
          <p key={id}>
            {technicalCapabilityLabel(id) ?? id}:{" "}
            {observation.known ? (enumLabel(observation.value) ?? String(observation.value)) : <>Not known. Code: <code>{observation.reason}</code></>}
          </p>
        ))}
        {host.known ? (
          <>
            <p>
              {host.value.password.known
                ? technicalPasswordState(host.value.password.value)
                : <>Password state not known. Code: <code>{host.value.password.reason}</code></>}
            </p>
            <p className="break-words">
              Target: {host.value.target.known ? host.value.target.value : <>Not known. Code: <code>{host.value.target.reason}</code></>}
            </p>
            <div className="grid gap-2">
              <Field id="remote-access-port" label="Port">
                <Input
                  id="remote-access-port"
                  inputMode="numeric"
                  onChange={(event) => setPort(event.target.value)}
                  placeholder={host.value.port.known ? String(host.value.port.value ?? "Unpinned") : "Unknown"}
                  value={port}
                />
              </Field>
              <div className="flex flex-wrap gap-3">
                {confirmPortSave ? (
                  <div aria-label="Save port" aria-modal="true" className="grid basis-full gap-3 rounded-lg border border-border p-3" role="alertdialog">
                    <p className="rr-g-text-body">Saving this port will stop existing remote access addresses while DataConnect applies the change.</p>
                    <div className="flex flex-wrap gap-3">
                      <Button tone="filled" disabled={busy} onClick={() => void savePort()} type="button">Save port</Button>
                      <Button tone="outlined" disabled={busy} onClick={() => setConfirmPortSave(false)} type="button">Cancel</Button>
                    </div>
                  </div>
                ) : (
                  <Button tone="outlined"
                    disabled={mutationBlocked}
                    onClick={() => setConfirmPortSave(true)}
                    type="button"
                  >
                    Save port
                  </Button>
                )}
              </div>
            </div>
          </>
        ) : (
          <p>Not known on this install.</p>
        )}
        {inventory?.providers.map((item) => (
          <div key={`${item.providerId}-${item.reach}`}>
            <p>
              {item.label} · Service id: {item.providerId} · Reach: <ValueReading value={item.reach} /> · Connection: <ValueReading value={item.transport} />
            </p>
            {Object.entries(item.availability).map(([kind, available]) => (
              <p key={kind}>
                <ValueReading value={kind} />: <ValueReading value={available.state} />
                {available.reason ? (
                  <>
                    {" — "}
                    <ValueReading value={available.reason} />
                  </>
                ) : null}
              </p>
            ))}
            {item.prerequisites.map((prerequisite) => (
              <p key={prerequisite.id}>
                <ValueReading value={prerequisite.id} />: <ValueReading value={prerequisite.state} /> ·{" "}
                {prerequisite.version.known ? prerequisite.version.value : <ValueReading value={prerequisite.version.reason} />} ·{" "}
                {prerequisite.observedAt ? formatLocalTime(prerequisite.observedAt, dates) : "not checked"}
              </p>
            ))}
          </div>
        ))}
      </Diagnostics> : null}
    </section>
    </DiagnosticsContext.Provider>
  );
  if (!frame) return content;
  const somethingWrong = Boolean(error) || stale || hostReasonShown;
  return somethingWrong ? (
    <CheckPage id="remote-access" title={frame.title} trail={frame.trail}>{content}</CheckPage>
  ) : (
    <TaskPage id="remote-access" title={frame.title} trail={frame.trail}>{content}</TaskPage>
  );
}
