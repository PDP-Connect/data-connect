"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Remote access: one page that draws the relay library's status object. The server hands over that
// status (`/state`) and the ways this computer can be reached (`/ways`); remote-access-view.ts decides what
// to show from them, remote-access-step-card.tsx draws the step the owner is asked for, and this file reads,
// polls and sends the owner's clicks (start, answer, stop). Nothing starts or is approved without a click.
import { Caption } from "@pdpp/brand-react";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { Input } from "@pdpp/operator-ui/ui/input";
import type { RouteSnapshot, RouteStep } from "@tnunamak/gozar";
import type { HostSettings } from "pdpp-reference-implementation/reachability-host-settings";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BoundedLoading } from "../components/bounded-loading.tsx";
import { Button } from "../components/button.tsx";
import { Field } from "../components/field.tsx";
import { CheckPage, type Crumb, TaskPage } from "../components/page-kinds.tsx";
import { SameWifiPausedNotice } from "../components/same-wifi-paused.tsx";
import { CopyAddress } from "../connect/copy-address.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import { enumLabel } from "../lib/enum-labels.ts";
import { readSameWifiPauseReason } from "../lib/same-wifi-paused.ts";
import { canRestartDesktop, type DesktopRestartOffer } from "./desktop-restart.ts";
import { CopyButton } from "./diagnostics.tsx";
import {
  Diagnostics,
  DiagnosticsContext,
  type DisplayError,
  ErrorNotice,
  type Recover,
  ReachabilityFailure,
  RecoveryContext,
  RemoteAccessFiles,
  toDisplayError,
} from "./diagnostics.tsx";
import { restartDataConnect } from "./failure-recovery.ts";
import { canOpenOwnerPasswordWindowAction, requestOwnerPasswordWindowAction } from "./owner-password-first-setup-actions.ts";
import { usePasswordWindow } from "./password-gate.ts";
import { CHOOSE_PASSWORD, PASSWORD_PROMPT } from "./password-prompt.ts";
import { isOpenThroughRoute } from "./remote-origin.ts";
import { DATACONNECT_NOT_RUNNING, publicError } from "./reachability-errors.ts";
import { requestReachability } from "./reachability-client.ts";
import { type GivenAnswer, StepCard } from "./remote-access-step-card.tsx";
import {
  ON_YOUR_PHONE,
  answerFor,
  CHECK_AGAIN,
  COPY_DETAILS,
  CHOOSE_A_WAY,
  NO_WAYS,
  SETTINGS_UNREADABLE,
  SETTINGS_UNREADABLE_LABEL,
  OTHER_WAYS,
  pollDelay,
  RECOMMENDED,
  STILL_GETTING_READY,
  remoteAccessView,
  HEADLINE_TURNING_ON,
  type ListedWay,
  pressAnswers,
  type RemoteAccessView,
  type StateAnswer,
  TURN_OFF,
  type WaysAnswer,
  type WayRow,
} from "./remote-access-view.ts";
import { StayOnNoticeView } from "./stay-on-notice.tsx";
import { stayOnForDisplay, stayOnOf, TURN_ON_AGAIN } from "./stay-on-status.ts";
import { technicalCapabilityLabel, technicalPasswordState } from "./technical/technical-words.ts";

/** Operating systems the host can run remote access on. The server reports its own as `host.platform`. */
const REMOTE_ACCESS_PLATFORMS: ReadonlySet<string> = new Set(["linux", "darwin"]);

/** Looking for the ways can take this long when a program on this computer does not answer; only then is the page stuck. */
const WAYS_LOADING_DELAY_MS = 45_000;

const isSameStep = (step: RouteStep, other: Pick<RouteStep, "id" | "revision" | "generation"> | null) =>
  other !== null && step.id === other.id && step.revision === other.revision && step.generation === other.generation;

const gotNoAnswer = (code: string) => code === "service_unreachable";

type Capabilities = Record<string, { known: boolean; value?: boolean | string; reason?: string }>;
type Host = { known: true; value: HostSettings } | { known: false; reason: string };

/**
 * The page when remote access cannot run on this computer, or when the host did not say which kind of
 * computer it is: one sentence, and what does work. `platform` is null when the host gave no usable answer.
 */
function PlatformNotice({ platform }: { platform: string | null }) {
  return (
    <div className="rr-g-stack" role="status">
      <p className="rr-g-verdict">
        {platform === null
          ? "DataConnect can’t tell what kind of computer this is, so remote access can’t be turned on here."
          : `Remote access isn’t available on ${platform === "win32" ? "Windows" : "this computer’s system"} yet.`}
      </p>
      <p className="rr-g-second">Assistants that run on this computer can still connect to DataConnect here.</p>
    </div>
  );
}

/** The status row of an Off page: one inline text flow, so on a narrow screen the words wrap under the dot. */
function OffStatusRow({ headline, possiblyLive }: { headline: string; possiblyLive: boolean }) {
  return (
    <p className="rr-g-text-body font-medium" role="status">
      <span aria-hidden="true" className="mr-2 inline-block size-2.5 rounded-full bg-muted-foreground/50 align-middle" />
      {headline}{" "}
      {possiblyLive ? null : <span className="font-normal text-muted-foreground">· Only this computer can open DataConnect.</span>}
    </p>
  );
}

function StatusRow({ headline, rest }: { headline: string; rest?: ReactNode }) {
  return (
    <p className="rr-g-text-body border-border/70 border-b py-3" role="status">
      <span className="text-primary">{headline}</span>
      {rest ? <span className="text-muted-foreground"> · {rest}</span> : null}
    </p>
  );
}

/** One way: what it states about itself, and the button that turns it on. */
function WayItem({ way, heading, label, disabled, quiet = false, onTurnOn }: { way: WayRow; heading: ReactNode; label: string; disabled: boolean; quiet?: boolean; onTurnOn: (way: WayRow) => void }) {
  return (
    <div className="grid gap-2 border-border/70 border-t py-3">
      {heading ? <Caption as="p">{heading}</Caption> : null}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <p className="rr-g-text-body font-medium">{way.name}</p>
          {way.sentences.length ? <p className="rr-g-text-body text-muted-foreground">{way.sentences.join(" ")}</p> : null}
          {way.note ? <p className="rr-g-text-body text-muted-foreground">{way.note}</p> : null}
          {way.support ? (
            <div>
              <CopyButton label={COPY_DETAILS} text={way.support} />
            </div>
          ) : null}
        </div>
        <Button aria-label={`${label} ${way.name}`} disabled={disabled} onClick={() => onTurnOn(way)} tone={quiet ? "outlined" : "filled"} type="button">
          {label}
        </Button>
      </div>
    </div>
  );
}

function WaysList({ ways, label, disabled, onTurnOn, onCheckAgain }: { ways: WayRow[]; label: string; disabled: boolean; onTurnOn: (way: WayRow) => void; onCheckAgain: () => void }) {
  const recommended = ways.find((way) => way.recommended);
  const others = ways.filter((way) => way !== recommended);
  const headingOf = (way: WayRow) => recommended ? OTHER_WAYS : way.heading;
  return (
    <fieldset aria-label={CHOOSE_A_WAY} className="grid gap-1" disabled={disabled}>
      <legend className="rr-g-text-body">{CHOOSE_A_WAY}</legend>
      {recommended ? <WayItem disabled={disabled} heading={RECOMMENDED} label={label} onTurnOn={onTurnOn} way={recommended} /> : null}
      {others.map((way, index) => (
        <WayItem
          disabled={disabled}
          heading={index === 0 || headingOf(others[index - 1]!) !== headingOf(way) ? headingOf(way) : null}
          key={way.key}
          label={label}
          onTurnOn={onTurnOn}
          quiet={recommended !== undefined}
          way={way}
        />
      ))}
      <div className="py-3">
        <Button onClick={onCheckAgain} tone="outlined" type="button">
          {CHECK_AGAIN}
        </Button>
      </div>
    </fieldset>
  );
}

export type RemoteAccessCheckStatus = "checking" | "complete" | "unavailable";

export function RemoteAccessSetting({
  assistantName,
  assistantReach,
  request = requestReachability,
  appVersion,
  technical = false,
  restart = null,
  canOpenPasswordWindow = canOpenOwnerPasswordWindowAction,
  openPasswordWindow = requestOwnerPasswordWindowAction,
  frame,
  onCheckStatus,
  detailsTarget,
}: {
  assistantName?: string;
  /** Set when the assistant being connected runs on the internet: only ways that give an internet address are offered. */
  assistantReach?: "internet";
  request?: typeof requestReachability;
  appVersion?: string;
  technical?: boolean;
  /** The desktop host's restart offer; null where DataConnect is not run by the desktop app. */
  restart?: DesktopRestartOffer | null;
  /**
   * The page's head. Given, the setting draws the page kind its state calls for: a Task while remote access is
   * set up or on, a Check when something is wrong (an error, a background service that does not answer).
   */
  frame?: { title: string; trail: readonly Crumb[] };
  canOpenPasswordWindow?: typeof canOpenOwnerPasswordWindowAction;
  openPasswordWindow?: typeof requestOwnerPasswordWindowAction;
  onCheckStatus?: (status: RemoteAccessCheckStatus) => void;
  /**
   * Where the technical details are drawn when the page keeps them apart from what went wrong; null until that
   * place is on the page. Without it they are drawn here.
   */
  detailsTarget?: HTMLElement | null;
}) {
  const dates = usePersonDate();
  const [answer, setAnswer] = useState<StateAnswer | null>(null);
  const [ways, setWays] = useState<WaysAnswer | null>(null);
  const [waysFailed, setWaysFailed] = useState(false);
  const [host, setHost] = useState<Host>({ known: false, reason: "loading" });
  const [capabilities, setCapabilities] = useState<Capabilities>({});
  const [capabilitiesRead, setCapabilitiesRead] = useState(false);
  const [detailsUnavailable, setDetailsUnavailable] = useState(false);
  // The last read that was answered with an error, or got no answer at all (the service is restarting or down).
  const [readError, setReadError] = useState<DisplayError | null>(null);
  const [noAnswer, setNoAnswer] = useState(false);
  // The server is still settling after start-up and refused for now: a plain wait, never an error card.
  const [gettingReady, setGettingReady] = useState(false);
  const [actionError, setActionError] = useState<DisplayError | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [canSetPasswordHere, setCanSetPasswordHere] = useState<boolean | null>(null);
  // The way whose Turn on was just pressed, with the facts the list stated beside it. That press also answers the way's own
  // first approval when it states the same facts (`pressAnswers`); a reload forgets it, and the page then asks.
  const [pressedWay, setPressedWay] = useState<ListedWay | null>(null);
  // The step the person said they did themselves. The library takes a step away with its answer, so the same one again means "not done yet".
  const [saidDone, setSaidDone] = useState<Pick<RouteStep, "id" | "revision" | "generation"> | null>(null);
  const [port, setPort] = useState("");
  const [confirmPortSave, setConfirmPortSave] = useState(false);
  const mounted = useRef(true);
  // Set in the click handler's own tick: `busy` renders only after it, so a fast second click would otherwise pass.
  const changing = useRef(false);
  // Orders every read of /state: a read lands only if no later read has landed since it started.
  const started = useRef(0);
  const landed = useRef(0);
  const answerNow = useRef<StateAnswer | null>(null);
  useEffect(() => {
    answerNow.current = answer;
  }, [answer]);
  // When the shown status was last read: an address whose proof ended by then is not shown as on.
  const [readAt, setReadAt] = useState(() => Date.now());
  // The list of ways asks the library to look at this computer, so it is read when the page enters Off and
  // after an owner action, never on the poll.
  const waysCurrent = useRef(false);
  const waysRequest = useRef(0);
  const sectionRef = useRef<HTMLElement>(null);
  const { openWindow } = usePasswordWindow(openPasswordWindow, () => sectionRef.current?.scrollIntoView?.());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const read = useCallback(async () => {
    const ticket = ++started.current;
    type Read = Awaited<ReturnType<typeof request>>;
    const settle = (path: string): Promise<Read | null> => request(path).catch(() => null);
    const [stateRead, hostRead, capabilityRead] = await Promise.all([settle("/state"), settle("/host-settings"), settle("/host-capabilities")]);
    if (!mounted.current || ticket < landed.current) return;
    landed.current = ticket;
    setReadAt(Date.now());
    if (hostRead?.ok) setHost(hostRead.data as Host);
    else if (technical) setHost({ known: false, reason: "read-failed" });
    if (capabilityRead?.ok) {
      setCapabilities(capabilityRead.data as Capabilities);
      setCapabilitiesRead(true);
    } else if (technical) {
      setCapabilities({});
      setCapabilitiesRead(false);
    }
    if (technical) setDetailsUnavailable(!hostRead?.ok || !capabilityRead?.ok);
    if (!stateRead || (!stateRead.ok && gotNoAnswer(stateRead.code))) {
      setNoAnswer(true);
      setReadError(null);
      return;
    }
    setNoAnswer(false);
    if (!stateRead.ok && stateRead.code === "busy") {
      setGettingReady(true);
      return;
    }
    setGettingReady(false);
    if (!stateRead.ok) {
      setReadError(toDisplayError(new ReachabilityFailure(stateRead), "load", undefined, "check"));
      return;
    }
    setReadError(null);
    const data = stateRead.data as { passwordSet?: boolean | null; route?: RouteSnapshot | null; exposure?: StateAnswer["exposure"]; exposurePending?: boolean };
    const next: StateAnswer = {
      passwordSet: data.passwordSet ?? null,
      route: data.route ?? null,
      stayOn: stayOnOf(stateRead.data),
      ...(data.exposure ? { exposure: data.exposure } : {}),
      ...(data.exposurePending === true ? { exposurePending: true } : {}),
    };
    answerNow.current = next;
    setAnswer(next);
    const off = next.route === null || next.route.status === "off";
    if (!off) {
      waysCurrent.current = false;
      waysRequest.current++;
    } else if (!waysCurrent.current && next.passwordSet !== false) {
      waysCurrent.current = true;
      const requestId = ++waysRequest.current;
      const waysRead = await settle(assistantReach === "internet" ? "/ways?for=assistant" : "/ways");
      if (!mounted.current || requestId !== waysRequest.current) return;
      if (waysRead?.ok) {
        setWays(waysRead.data as WaysAnswer);
        setWaysFailed(false);
      } else {
        waysCurrent.current = false;
        setWaysFailed(true);
      }
    }
  }, [assistantReach, request, technical]);

  // The poll: fast while the route moves or waits for the owner, slow otherwise.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const tick = async () => {
      await read().catch(() => undefined);
      if (active) timer = setTimeout(() => void tick(), pollDelay(answerNow.current?.route ?? null));
    };
    void tick();
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [read]);

  const validUntil = answer?.route?.address?.validUntil;
  useEffect(() => {
    const expiresAt = validUntil ? Date.parse(validUntil) : Number.NaN;
    const remaining = expiresAt - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    const timer = setTimeout(() => setReadAt(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [validUntil]);

  const stayOn = stayOnForDisplay(answer);
  const route = answer?.route;
  const cleanupUnconfirmed = route?.cleanup.state === "unconfirmed";
  const changingAddress = cleanupUnconfirmed ? route.cleanup.next?.retrying === true : route &&
    (route.status === "starting" || route.status === "stopping" || (route.status === "down" && route.down?.retrying));
  const checking = gettingReady || !answer || answer.exposurePending || stayOn?.state === "checking" || changingAddress;
  const exposure = answer?.exposure ?? route?.exposure;
  const exposureUnconfirmed = cleanupUnconfirmed || exposure === "unknown" || stayOn?.state === "cleanup-unconfirmed";
  const checkFailed = readError || noAnswer || detailsUnavailable || (!checking && exposureUnconfirmed);
  const checkStatus = checkFailed ? "unavailable" : checking ? "checking" : "complete";
  useEffect(() => {
    onCheckStatus?.(checkStatus);
  }, [onCheckStatus, checkStatus]);

  const reportedPlatform = capabilities["host.platform"];
  const reportedName =
    reportedPlatform?.known === true && typeof reportedPlatform.value === "string" && reportedPlatform.value !== "" ? reportedPlatform.value : null;
  const unsupportedPlatform = reportedName !== null && !REMOTE_ACCESS_PLATFORMS.has(reportedName) ? reportedName : null;
  const platformConfirmed = reportedName !== null && unsupportedPlatform === null;
  const platformUnknown = capabilitiesRead && reportedName === null;
  const view: RemoteAccessView = remoteAccessView({
    state: answer,
    ways,
    assistant: { ...(assistantName ? { name: assistantName } : {}), ...(assistantReach ? { reach: assistantReach } : {}) },
    now: readAt,
    dates,
  });
  const passwordMissing = view.screen === "off" && view.passwordMissing && platformConfirmed;
  useEffect(() => {
    if (!passwordMissing) return;
    let current = true;
    void canOpenPasswordWindow()
      .then((available) => current && setCanSetPasswordHere(available))
      .catch(() => current && setCanSetPasswordHere(false));
    return () => {
      current = false;
    };
  }, [passwordMissing, canOpenPasswordWindow]);

  async function send<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    const result = await request(path, body);
    if (!result.ok) throw new ReachabilityFailure(result);
    return result.data as T;
  }
  /** One change at a time. A failure is the page's error; the next read replaces whatever the change left. */
  async function change(run: () => Promise<void>, action: "turn-on" | "turn-off" | "change" = "turn-on") {
    if (changing.current) return;
    changing.current = true;
    setBusy(true);
    setActionError(null);
    setGettingReady(false);
    try {
      await run();
    } catch (failure) {
      if (failure instanceof ReachabilityFailure && failure.detail.code === "busy") setGettingReady(true);
      else setActionError(toDisplayError(failure, "action", undefined, action));
    } finally {
      changing.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  /** A snapshot the server returned: it replaces the route unless a newer one is already shown. */
  function adopt(route: RouteSnapshot) {
    landed.current = ++started.current;
    setAnswer((current) =>
      current && (current.route === null || route.revision >= current.route.revision) ? { ...current, route } : current
    );
    waysCurrent.current = false;
    waysRequest.current++;
  }
  async function refresh() {
    await read().catch(() => undefined);
  }

  /** The owner asks for a fresh look at this computer's ways. */
  const checkAgain = () => {
    setWaysFailed(false);
    waysCurrent.current = false;
    waysRequest.current++;
    void refresh();
  };
  const turnOn = (way: WayRow) => {
    // With a setup in between, the way's own question comes much later than this press: then it is asked.
    setPressedWay(ways?.ways.find(({ id, need, steps }) => id === way.id && need === way.need && steps <= 1) ?? null);
    return change(async () => {
      try {
        adopt(await send<RouteSnapshot>("/start", { way: way.id, need: way.need }));
      } catch (failure) {
        // It did not start, so the press answers nothing that is started later or elsewhere.
        setPressedWay(null);
        throw failure;
      }
      await refresh();
    });
  };
  const turnOnAgain = (revision: number) =>
    change(async () => {
      adopt(await send<RouteSnapshot>("/start", { retryRevision: revision }));
      await refresh();
    });
  const answerStep = (step: RouteStep, given: GivenAnswer) =>
    change(async () => {
      const result = await request("/answer", answerFor(step, given));
      if (!result.ok) {
        // The step moved on while the owner read it: show the step that is current, say nothing of it.
        if (result.code === "step_changed") return refresh();
        throw new ReachabilityFailure(result);
      }
      setSaidDone(step);
      adopt(result.data as RouteSnapshot);
      await refresh();
    });
  const turnOff = () => {
    setPressedWay(null);
    return change(async () => {
      adopt(await send<RouteSnapshot>("/stop", {}));
      await refresh();
    }, "turn-off");
  };
  /** Turning off an address this page was opened through closes the page: the owner confirms first. */
  const requestTurnOff = () => {
    const url = answer?.route?.address?.url ?? null;
    if (isOpenThroughRoute(window.location.origin, url)) setConfirmStop(true);
    else void turnOff();
  };
  async function turnOffSavedSetting() {
    if (!host.known) return;
    const settings = host.value;
    await change(async () => {
      const updated = await send<HostSettings>("/host-settings", {
        expectedRevision: settings.revision,
        mode: "off",
        port: null,
        acknowledgeDisconnect: true,
      });
      setHost({ known: true, value: updated });
      await refresh();
    }, "change");
  }
  async function savePort() {
    if (!host.known) return;
    const settings = host.value;
    await change(async () => {
      const value = port.trim() === "" ? null : Number(port);
      if (value !== null && (!Number.isInteger(value) || value < 1 || value > 65_535)) {
        throw new ReachabilityFailure(publicError("invalid_input", "Enter a port between 1 and 65535.", "change"));
      }
      const updated = await send<HostSettings>("/host-settings", {
        expectedRevision: settings.revision,
        mode: settings.mode,
        port: value,
        acknowledgeDisconnect: true,
      });
      setHost({ known: true, value: updated });
      setConfirmPortSave(false);
      await refresh();
    }, "change");
  }
  async function setPassword() {
    // The native shell reads this address before it restarts, so the card is reopened afterwards.
    await change(async () => {
      const result = await openWindow();
      if (!result.ok) throw new ReachabilityFailure(publicError("owner_password_required", result.message, "change"));
    }, "change");
  }

  const recover: Recover = {
    request,
    onTryAgain: () => {
      setActionError(null);
      void refresh();
    },
    onRefresh: () => {
      setActionError(null);
      void refresh();
    },
    ...(restart && canRestartDesktop(restart) ? { onRestart: () => restartDataConnect(restart.launchId) } : {}),
  };
  const error = actionError ?? readError;
  const desktopControlsAbsent = !host.known && host.reason === "host-supervisor-unavailable";
  const hostReasonShown = !host.known && host.reason !== "loading" && !desktopControlsAbsent;
  const lanPaused = host.known && Boolean(host.value.lanPaused);
  const settingsUnreadable = host.known && host.value.unreadable === true;
  const lanPauseReason = readSameWifiPauseReason(host.known ? host.value.lanPaused : undefined);
  const waiting = busy || noAnswer;
  const step = answer?.route?.step ?? null;
  const alreadyAnswered = pressedWay !== null && pressAnswers(pressedWay, answer?.route);
  // Any other step ends what the press said yes to: a question that comes after it is asked.
  if (pressedWay && step && !alreadyAnswered) setPressedWay(null);
  // Forgotten once it is sent, whatever the answer: a step that moved on, or a failure, is shown and asked.
  const answerFromPress = useEffectEvent(() => {
    // Compared again at the moment of sending: the step may have been replaced since the page was drawn.
    if (step && pressedWay && pressAnswers(pressedWay, answer?.route)) void answerStep(step, { approve: true }).finally(() => { if (mounted.current) setPressedWay(null); });
  });
  useEffect(() => {
    if (!alreadyAnswered || busy) return;
    const send = setTimeout(() => answerFromPress(), 0);
    return () => clearTimeout(send);
  }, [alreadyAnswered, busy]);
  const retryRevision = answer?.route?.status === "down" ? answer.route.revision : null;

  const turnOffButton = (
    <div className="flex flex-wrap gap-3">
      <Button disabled={busy} onClick={requestTurnOff} tone="outlined" type="button">
        {TURN_OFF}
      </Button>
    </div>
  );

  const turningOn = (headline: string, words: string | null) => (
    <section aria-label="Turning on" className="grid">
      <StatusRow headline={headline} rest={words} />
      <div className="grid gap-3 py-3">{turnOffButton}</div>
    </section>
  );

  function screen(): ReactNode {
    switch (view.screen) {
      case "unknown":
        return error || noAnswer ? null : (
          <BoundedLoading>
            <p className="rr-g-text-body text-muted-foreground" role="status">
              Checking this computer…
            </p>
          </BoundedLoading>
        );
      case "starting":
        return turningOn(view.headline, view.words);
      case "needs-you":
        if (alreadyAnswered) {
          return turningOn(HEADLINE_TURNING_ON, null);
        }
        return (
          <section aria-label={view.headline ?? view.step?.title ?? NEEDS_YOU} className="grid gap-3">
            {view.headline ? <StatusRow headline={view.headline} /> : null}
            {view.step && step ? (
              <StepCard busy={waiting} key={step.id} notDoneYet={view.step.byPerson && isSameStep(step, saidDone)} onAnswer={(given) => answerStep(step, given)} step={view.step} />
            ) : null}
            {view.step?.kind === "approve" && !view.step.byPerson ? null : turnOffButton}
          </section>
        );
      case "on":
        return (
          <section aria-label="On" className="grid">
            <StatusRow headline={view.headline} rest={[view.where, view.checked].filter(Boolean).join(" · ")} />
            <div className="grid gap-3 py-3">
              {view.changed ? <p className="rr-g-text-body">{view.changed}</p> : null}
              <span className="rr-g-text-small text-muted-foreground">Your address</span>
              <CopyAddress address={view.address} />
              <p className="rr-g-text-body text-muted-foreground">{ON_YOUR_PHONE}</p>
              {turnOffButton}
            </div>
          </section>
        );
      case "down":
        return (
          <section aria-label="Down" className="grid">
            <StatusRow headline={view.headline} />
            <div className="grid gap-3 py-3">
              <p className="rr-g-text-body">{view.words}</p>
              {!view.retrying && retryRevision !== null ? (
                <div>
                  <Button disabled={waiting} onClick={() => turnOnAgain(retryRevision)} tone="filled" type="button">
                    {TURN_ON_AGAIN}
                  </Button>
                </div>
              ) : null}
              {turnOffButton}
            </div>
          </section>
        );
      case "closing":
        return (
          <section aria-label="Turning off" className="grid">
            <StatusRow headline={view.headline} />
            <div className="grid gap-3 py-3">
              <p className="rr-g-text-body" role="status">
                {view.words}
              </p>
              {view.detail ? <p className="rr-g-text-body text-muted-foreground">{view.detail}</p> : null}
              {turnOffButton}
            </div>
          </section>
        );
      case "off":
        return (
          <section aria-label={stayOn?.state === "checking" ? "Remote access" : "Turn on remote access"} className="grid gap-4">
            {lanPaused || settingsUnreadable ? (
              <div className="rr-g-stack">
                {settingsUnreadable ? (
                  <div className="rr-g-stack" role="status">
                    <p className="rr-g-text-body font-medium">{SETTINGS_UNREADABLE_LABEL}</p>
                    <p className="rr-g-text-body text-muted-foreground">{SETTINGS_UNREADABLE}</p>
                  </div>
                ) : (
                  <SameWifiPausedNotice reason={lanPauseReason} />
                )}
                <div className="rr-g-buttons">
                  <Button disabled={busy} onClick={() => void turnOffSavedSetting()} tone="outlined" type="button">
                    {TURN_OFF}
                  </Button>
                </div>
              </div>
            ) : null}
            {/* An address from settings that can't be read may be on, so the page does not say Off. */}
            {settingsUnreadable && !view.possiblyLive ? null : <OffStatusRow headline={view.headline} possiblyLive={view.possiblyLive} />}
            {view.possiblyLive ? turnOffButton : null}
            {view.notice ? (
              <p className="rr-g-text-body" role="status">
                {view.notice}
              </p>
            ) : null}
            {unsupportedPlatform !== null || platformUnknown ? (
              <PlatformNotice platform={unsupportedPlatform} />
            ) : passwordMissing ? (
              canSetPasswordHere === true ? (
                <div className="grid gap-2 border-y border-border/70 py-3">
                  <p className="rr-g-text-body max-w-prose">{PASSWORD_PROMPT}</p>
                  <div className="flex flex-wrap gap-3">
                    <Button disabled={waiting} onClick={() => void setPassword()} tone="filled" type="button">
                      {CHOOSE_PASSWORD}
                    </Button>
                  </div>
                </div>
              ) : canSetPasswordHere === false ? (
                <p className="rr-g-text-body">Choose a password in the DataConnect app on the computer that runs it.</p>
              ) : (
                <p className="rr-g-text-body text-muted-foreground" role="status">
                  Checking where you can choose a password…
                </p>
              )
            ) : view.passwordMissing || !platformConfirmed ? null : (
              <div className="grid gap-4">
                {assistantName ? null : (
                  <p className="rr-g-text-body text-muted-foreground">
                    Choose whether to use DataConnect from your phone or with an app.
                  </p>
                )}
                {view.guidance ? (
                  <p className="rr-g-text-body" role="status">
                    {view.guidance}
                  </p>
                ) : null}
                {waysFailed ? (
                  <div className="rr-g-stack">
                    <p className="rr-g-text-body" role="status">Couldn’t check how to turn on remote access.</p>
                    <Button onClick={checkAgain} tone="outlined">{CHECK_AGAIN}</Button>
                  </div>
                ) : ways === null ? (
                  <BoundedLoading delayMs={WAYS_LOADING_DELAY_MS}>
                    <p className="rr-g-text-body text-muted-foreground" role="status">
                      Checking this computer…
                    </p>
                  </BoundedLoading>
                ) : view.ways.length === 0 ? (
                  <div className="grid gap-3">
                    <p className="rr-g-text-body" role="status">
                      {NO_WAYS}
                    </p>
                    <div className="flex flex-wrap gap-3">
                      <Button onClick={checkAgain} tone="outlined" type="button">
                        {CHECK_AGAIN}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <WaysList disabled={waiting} label={view.turnOnLabel} onCheckAgain={checkAgain} onTurnOn={(way) => void turnOn(way)} ways={view.ways} />
                )}
              </div>
            )}
          </section>
        );
    }
  }

  const details = technical ? (
    <Diagnostics label="Remote access details">
      <RemoteAccessFiles request={request} />
      {Object.entries(capabilities).map(([id, observation]) => {
        const label = technicalCapabilityLabel(id);
        if (!label) return null;
        return (
          <p key={id}>
            {label}:{" "}
            {observation.known ? (enumLabel(observation.value) ?? String(observation.value)) : <>Not known. Code: <code>{observation.reason}</code></>}
          </p>
        );
      })}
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
                    <Button disabled={busy} onClick={() => void savePort()} tone="filled" type="button">Save port</Button>
                    <Button disabled={busy} onClick={() => setConfirmPortSave(false)} tone="outlined" type="button">Cancel</Button>
                  </div>
                </div>
              ) : (
                <Button disabled={waiting} onClick={() => setConfirmPortSave(true)} tone="outlined" type="button">
                  Save port
                </Button>
              )}
            </div>
          </div>
        </>
      ) : (
        <p>Remote access host settings: {host.reason === "read-failed" ? "Could not read." : "Not known on this install."}</p>
      )}
    </Diagnostics>
  ) : null;

  const content = (
    <DiagnosticsContext.Provider value={{ ...(appVersion ? { appVersion } : {}), technical }}>
      <section aria-label="Remote access" className="grid gap-4" ref={sectionRef}>
        {technical ? null : (
          <>
            {confirmStop ? (
              <div aria-label="Turn off remote access" aria-modal="true" className="grid gap-3 rounded-xl border p-4" role="alertdialog">
                <p className="rr-g-text-body font-medium">You’re using this address now. Turning it off will close this page.</p>
                <div className="flex flex-wrap gap-3">
                  <Button
                    onClick={() => {
                      setConfirmStop(false);
                      void turnOff();
                    }}
                    tone="filled"
                    type="button"
                  >
                    {TURN_OFF}
                  </Button>
                  <Button onClick={() => setConfirmStop(false)} tone="outlined" type="button">
                    Cancel
                  </Button>
                </div>
              </div>
            ) : null}
            <RecoveryContext.Provider value={recover}>{error ? <ErrorNotice error={error} /> : null}</RecoveryContext.Provider>
            {gettingReady ? (
              <p className="rr-g-text-body text-muted-foreground" role="status">
                {STILL_GETTING_READY}
              </p>
            ) : null}
            {noAnswer && !error ? (
              <p className="rr-g-text-body text-muted-foreground" role="status">
                {DATACONNECT_NOT_RUNNING} Changes are paused.
              </p>
            ) : null}
            {hostReasonShown && !error ? (
              <p className="rr-g-text-body text-muted-foreground" role="status">
                {DATACONNECT_NOT_RUNNING}
              </p>
            ) : null}
            {stayOn && stayOn.state !== "checking" && view.screen !== "on" && view.screen !== "closing" ? (
              <StayOnNoticeView showAction={false} status={stayOn} />
            ) : null}
            {screen()}
          </>
        )}
        {technical && error ? (
          <RecoveryContext.Provider value={recover}>
            <ErrorNotice error={error} />
          </RecoveryContext.Provider>
        ) : null}
        {technical && !error ? (
          noAnswer ? <p role="status">{DATACONNECT_NOT_RUNNING}</p>
            : detailsUnavailable ? <p role="status">DataConnect couldn’t read remote access details.</p>
            : checkStatus === "checking" ? <p role="status">Checking remote access…</p>
            : null
        ) : null}
        {technical && !checking && !readError && !noAnswer && exposureUnconfirmed ? (
          <p role="status">
            DataConnect couldn’t confirm whether a remote access address is open.{" "}
            <a className="underline" href="/settings/remote-access">Open Remote access</a>.
          </p>
        ) : null}
        {detailsTarget === undefined ? details : detailsTarget ? createPortal(details, detailsTarget) : null}
      </section>
    </DiagnosticsContext.Provider>
  );
  if (!frame) return content;
  const somethingWrong = Boolean(error) || noAnswer || hostReasonShown;
  return somethingWrong ? (
    <CheckPage id="remote-access" title={frame.title} trail={frame.trail}>
      {content}
    </CheckPage>
  ) : (
    <TaskPage id="remote-access" title={frame.title} trail={frame.trail}>
      {content}
    </TaskPage>
  );
}
