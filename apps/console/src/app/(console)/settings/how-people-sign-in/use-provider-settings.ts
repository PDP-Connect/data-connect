// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { z } from "zod";
import { TOO_MANY_ATTEMPTS } from "../provider-words.ts";

const slot = z.object({
  issuer: z.string(),
  clientId: z.string(),
  hasClientSecret: z.boolean(),
  label: z.string(),
  revision: z.string().min(1),
  tested: z.boolean(),
});
const configSchema = z.object({
  callback: z.string(),
  active: slot.nullable(),
  draft: slot.nullable(),
  csrfToken: z.string().min(1),
  providerOnlyPeople: z.array(z.string()).optional(),
  canConfirmWithProvider: z.boolean().optional(),
});
const revisionSchema = z.object({ revision: z.string().min(1) });
const errorSchema = z.object({ error: z.object({ code: z.string(), configured_origin: z.unknown().optional() }) });

type Config = z.infer<typeof configSchema>;
type Fields = Pick<z.infer<typeof slot>, "issuer" | "clientId" | "label">;
export type ProviderProblemMessage = { message: string; configuredOrigin: string | null };
/** `unconfirmed`: a change may have been saved, so what is offered is "Check", which reads the saved state again. */
type Load = { config: Config } | { problem: ProviderProblemMessage; unconfirmed: boolean } | null;
const configPath = "/owner/provider/config";
const enablePath = "/owner/provider/enable";
const disablePath = "/owner/provider/disable";
type WritePath = typeof configPath | typeof enablePath | typeof disablePath;
const unconfirmedMessage = "Couldn’t confirm the change. It may have been saved.";
const loadFailedMessage = "Couldn’t load the sign-in settings. Try again.";

/** A request that has not finished, body included, by now is given up on. */
const DEADLINE_MS = 10_000;

/**
 * Runs one request and everything read from its answer under a single deadline. The deadline ends the
 * request and rejects with `timeoutMessage`; leaving the page (`lifetime` aborted) rejects with the abort
 * itself, so callers can tell the two apart and stay quiet after unmount.
 */
async function within<T>(
  run: (signal: AbortSignal) => Promise<T>,
  lifetime: AbortSignal,
  deadlineMs: number,
  timeoutMessage: string
): Promise<T> {
  const attempt = new AbortController();
  const endAttempt = () => attempt.abort();
  lifetime.addEventListener("abort", endAttempt, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      attempt.abort();
      reject(new Error(timeoutMessage));
    }, deadlineMs);
  });
  try {
    if (lifetime.aborted) {
      attempt.abort();
    }
    return await Promise.race([run(attempt.signal), expired]);
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener("abort", endAttempt);
  }
}

const testProblems: ReadonlyMap<string, string> = new Map([
  ["provider_admin_required", "Sign in as an admin to test the sign-in service."],
  ["provider_existing_proof_required", "Confirm your current sign-in before testing the new settings."],
  ["provider_password_rate_limited", TOO_MANY_ATTEMPTS],
  ["stale_provider_config", "The sign-in service settings changed since this page opened. Open them again, then test."],
  ["provider_discovery_failed", "The sign-in service’s address didn’t answer. Check the address and try again."],
  ["provider_busy", "The sign-in service is busy. Try again in a moment."],
  ["invalid_provider_attempt", "This test has expired. Start a new test sign-in."],
  ["provider_cancelled", "The test sign-in was cancelled. Try again when you’re ready."],
  ["invalid_provider_response", "The sign-in service didn’t finish the test. Try again."],
  [
    "provider_verification_failed",
    "DataConnect couldn’t verify the test sign-in. Check your app settings and try again.",
  ],
  ["provider_test_conflict", "This test sign-in couldn’t be saved. Start a new test."],
]);
const dependentSaveRefusal =
  "Some people sign in only through the current service. Before you change the sign-in service address or Client ID, each of them needs to add a password or be removed."
const dependentTurnOffRefusal =
  "Some people sign in only through this service. Each of them needs to add a password or be removed first."
/** The refusals that name people with no way in but the service: the page tells the admin where a password is added. */
export const dependentRefusals: ReadonlySet<string> = new Set([dependentSaveRefusal, dependentTurnOffRefusal])
const saveProblems: ReadonlyMap<string, string> = new Map([
  ["invalid_provider_config", "Check the sign-in service address, Client ID and name on the button."],
  ["provider_only_people", dependentSaveRefusal],
  ["identity_taken", "This sign-in already belongs to someone else here. Test again with your own sign-in."],
  ["stale", "Test sign-in has expired or the settings changed. Test again before saving."],
  [
    "provider_origin_unconfigured",
    "Set an address people can use to reach this server before setting up a sign-in service.",
  ],
  ["provider_origin_mismatch", "Open DataConnect at the server’s configured address to manage the sign-in service."],
]);

const turnOffProblems: ReadonlyMap<string, string> = new Map([
  ["provider_only_people", dependentTurnOffRefusal],
  ["stale", "The sign-in settings changed. Open the settings again, then try again."],
  ["provider_link_password_required", "That password didn’t match. Try again."],
  ["provider_password_rate_limited", TOO_MANY_ATTEMPTS],
]);

function savedFields(config: Config): Fields {
  const candidate = config.draft ?? config.active;
  return {
    issuer: candidate?.issuer ?? "",
    clientId: candidate?.clientId ?? "",
    label: candidate?.label ?? "",
  };
}

function difference(left: Fields, right: Fields): boolean {
  return left.issuer !== right.issuer || left.clientId !== right.clientId || left.label !== right.label;
}

function request(path: WritePath, payload?: object, signal?: AbortSignal) {
  return fetch(path, {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    signal,
    ...(payload
      ? {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : { headers: { Accept: "application/json" } }),
  });
}

function safeConfiguredOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.username || url.password || url.href !== `${url.origin}/`) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

class ProviderSettingsError extends Error {
  readonly code: string;
  readonly configuredOrigin: string | null;

  constructor(message: string, code: string, configuredOrigin: string | null) {
    super(message);
    this.code = code;
    this.configuredOrigin = configuredOrigin;
  }
}

function toProblemMessage(error: unknown, fallback: string): ProviderProblemMessage {
  return {
    message: error instanceof Error ? error.message : fallback,
    configuredOrigin: error instanceof ProviderSettingsError ? error.configuredOrigin : null,
  };
}

async function problem(response: Response, fallback: string): Promise<ProviderSettingsError> {
  const body = errorSchema.safeParse(await response.json().catch(() => null));
  return providerProblem(body.success ? body.data.error : { code: "" }, fallback);
}

const problems: ReadonlyMap<string, string> = new Map([...testProblems, ...saveProblems]);

function providerProblem(
  { code, configured_origin }: z.infer<typeof errorSchema>["error"],
  fallback: string,
  messages: ReadonlyMap<string, string> = problems
) {
  const message = messages.get(code) ?? fallback;
  const configuredOrigin = code === "provider_origin_mismatch" ? safeConfiguredOrigin(configured_origin) : null;
  return new ProviderSettingsError(message, code, configuredOrigin);
}

function readConfig(lifetime: AbortSignal, deadlineMs: number): Promise<Config> {
  return within(
    async (signal) => {
      const response = await request(configPath, undefined, signal);
      if (!response.ok) {
        throw await problem(response, loadFailedMessage);
      }
      const config = configSchema.safeParse(await response.json().catch(() => null));
      if (!config.success) {
        throw new Error(loadFailedMessage);
      }
      return config.data;
    },
    lifetime,
    deadlineMs,
    loadFailedMessage
  );
}

type WriteReply = { status: number; body: unknown };
type WriteAcknowledgement = { kind: "confirmed"; revision?: string };
type WriteFailure = { kind: "refused"; issue: ProviderSettingsError } | { kind: "unconfirmed" };

// These owner routes and their shared guards refuse before changing the settings.
const sharedRefusals = new Set([
  "400 provider_origin_mismatch",
  "401 conflicting_credentials",
  "401 no_credential",
  "401 person_removed",
  "401 provider_admin_required",
  "401 unknown_person",
  "403 csrf_token_invalid",
  "403 provider_admin_required",
  "403 server_pages_need_session",
  "403 unsupported_credential",
  "404 provider_origin_unconfigured",
]);
const writeRefusals = {
  [configPath]: new Set([
    "400 invalid_provider_config",
    "409 credential_encryption_key_file_unreadable",
    "409 credential_encryption_key_invalid",
    "409 credential_encryption_key_missing",
    "409 credential_plaintext_invalid",
  ]),
  [enablePath]: new Set(["409 identity_taken", "409 provider_only_people", "409 stale"]),
  [disablePath]: new Set([
    "401 provider_link_password_required",
    "409 provider_only_people",
    "409 stale",
    "429 provider_password_rate_limited",
  ]),
};
const writeFallback = {
  [configPath]: "Couldn’t save the sign-in settings. Try again.",
  [enablePath]: "Couldn’t turn on the sign-in service. Try again.",
  [disablePath]: "Couldn’t turn off the sign-in service. Try again.",
};
const writeMessages = {
  [configPath]: problems,
  [enablePath]: problems,
  [disablePath]: new Map([...saveProblems, ...turnOffProblems]),
};

function classifyWrite(path: WritePath, reply: WriteReply | null): WriteAcknowledgement | WriteFailure {
  if (!reply || reply.status >= 500) return { kind: "unconfirmed" };
  if (path !== configPath && reply.status === 204) return { kind: "confirmed" };
  if (path === configPath && reply.status === 201) {
    const revision = revisionSchema.safeParse(reply.body);
    if (revision.success) return { kind: "confirmed", revision: revision.data.revision };
  }
  const refusal = errorSchema.safeParse(reply.body);
  if (refusal.success) {
    const key = `${reply.status} ${refusal.data.error.code}`;
    if (sharedRefusals.has(key) || writeRefusals[path].has(key)) {
      return { kind: "refused", issue: providerProblem(refusal.data.error, writeFallback[path], writeMessages[path]) };
    }
  }
  return { kind: "unconfirmed" };
}

/**
 * One write and the read of what it left, each under the deadline. Only a refusal the server is known to send
 * before changing anything is "refused". No answer in time, a broken connection, an answer that cannot be
 * read, or a read-back that fails is "unconfirmed": the change may have gone through.
 */
async function writeSettings(
  path: WritePath,
  payload: object,
  lifetime: AbortSignal,
  deadlineMs: number,
  onReadBack?: () => void
): Promise<(WriteAcknowledgement & { config: Config }) | WriteFailure> {
  let reply: WriteReply | null = null;
  try {
    reply = await within(
      async (signal) => {
        const response = await request(path, payload, signal);
        const { status } = response;
        const body = status === 204 || status >= 500 ? null : await response.json().catch(() => null);
        return { status, body };
      },
      lifetime,
      deadlineMs,
      unconfirmedMessage
    );
  } catch (error) {
    if (lifetime.aborted) throw error;
    // The request may have reached the server even if no answer came back in time.
  }
  const outcome = classifyWrite(path, reply);
  if (outcome.kind !== "confirmed") return outcome;
  onReadBack?.();
  const config = await readConfig(lifetime, deadlineMs).catch((error: unknown) => {
    if (lifetime.aborted) throw error;
    return null;
  });
  return config ? { ...outcome, config } : { kind: "unconfirmed" };
}

type FoldState = { open: boolean; revision: number };
type FoldEvent =
  | { type: "activated" | "test-started" | "test-passed" | "refused" | "edit" | "undo" | "test-cancelled" }
  | { type: "toggled"; open: boolean; revision: number };

function reduceFold(state: FoldState, event: FoldEvent): FoldState {
  switch (event.type) {
    case "activated":
      return { open: false, revision: state.revision + 1 };
    case "test-started":
    case "test-passed":
    case "refused":
    case "edit":
    case "test-cancelled":
      return { open: true, revision: state.revision + 1 };
    case "undo":
      return state;
    case "toggled":
      // A queued toggle can report an older DOM state before React commits the new one.
      return event.revision === state.revision && event.open !== state.open ? { ...state, open: event.open } : state;
  }
}

type Feedback = { value: string | ProviderProblemMessage; testFailed: boolean };

function initialFeedback(testResult?: string): Feedback | null {
  const value = testProblems.get(testResult ?? "");
  return value ? { value, testFailed: true } : null;
}

function clearResultFromAddress() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("test")) {
    return;
  }
  url.searchParams.delete("test");
  window.history.replaceState(window.history.state, "", url);
}

export function useProviderSettings(testResult?: string, deadlineMs: number = DEADLINE_MS) {
  const [load, setLoad] = useState<Load>(null);
  const [fields, setFields] = useState<Fields>(() => ({ issuer: "", clientId: "", label: "" }));
  const [secretPresent, setSecretPresent] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const [feedback, setFeedback] = useState(() => initialFeedback(testResult));
  // The address's test result is read once, on arrival; the first load needs to know whether it was a failure.
  const [arrivedWithTestFailure] = useState(() => feedback?.testFailed === true);
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState(false);
  const [needsTest, setNeedsTest] = useState(false);
  const [fold, dispatchFold] = useReducer(reduceFold, { open: false, revision: 0 });
  // Aborted when the page is left; anything still waiting then ends quietly instead of setting state.
  const life = useRef(new AbortController());
  const previouslyActive = useRef<boolean | null>(null);
  // Set while a change may have been saved; kept on screen until a read of the settings succeeds, so a failed
  // read never replaces "it may have been saved" with a plain read error.
  const unconfirmed = useRef(false);

  function setLoaded(nextConfig: Config, returnedTestFailure = false) {
    if (nextConfig.active) {
      if (previouslyActive.current === false) {
        dispatchFold({ type: "activated" });
      } else if (returnedTestFailure) {
        dispatchFold({ type: "refused" });
      } else if (nextConfig.draft?.tested) {
        dispatchFold({ type: "test-passed" });
      }
    }
    previouslyActive.current = nextConfig.active !== null;
    unconfirmed.current = false;
    setLoad({ config: nextConfig });
    setFields(savedFields(nextConfig));
    setSecretPresent(false);
    setClearSecret(false);
  }

  function loadFailed(error: unknown) {
    setLoad(
      unconfirmed.current
        ? { problem: { message: unconfirmedMessage, configuredOrigin: null }, unconfirmed: true }
        : { problem: toProblemMessage(error, loadFailedMessage), unconfirmed: false }
    );
  }

  /** The change may or may not have gone through: only reading the settings again can say. */
  function uncertain() {
    unconfirmed.current = true;
    setLoad({ problem: { message: unconfirmedMessage, configuredOrigin: null }, unconfirmed: true });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: the first load runs once: `deadlineMs` and the test flag are fixed for the page, and the handlers only read refs and setters.
  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    readConfig(controller.signal, deadlineMs).then(
      (nextConfig) => {
        if (!controller.signal.aborted) {
          setLoaded(nextConfig, arrivedWithTestFailure);
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          loadFailed(error);
        }
      }
    );
    return () => controller.abort();
  }, [arrivedWithTestFailure, deadlineMs]);

  const config = load && "config" in load ? load.config : null;
  const existingSecret = (config?.draft ?? config?.active)?.hasClientSecret === true;
  const changed = secretPresent || clearSecret || (config ? difference(fields, savedFields(config)) : false);
  const changingRegistration = config?.active
    ? fields.issuer.trim() !== config.active.issuer || fields.clientId.trim() !== config.active.clientId
    : false;
  const providerProofLabel = config?.canConfirmWithProvider === true ? config.active?.label : undefined;
  const tested = config?.draft?.tested === true && !needsTest && !changed;

  function clearFeedback() {
    setFeedback(null);
    clearResultFromAddress();
  }

  function refuse(message: string | ProviderProblemMessage, currentConfig = config) {
    setFeedback({ value: message, testFailed: false });
    if (currentConfig?.active) dispatchFold({ type: "refused" });
  }

  function edit(nextFields: Fields, nextSecretPresent: boolean, nextClearSecret: boolean) {
    clearFeedback();
    if (!config?.active) return;
    const stillEdited = nextSecretPresent || nextClearSecret || difference(nextFields, savedFields(config));
    dispatchFold({ type: stillEdited ? "edit" : "undo" });
  }

  function changeField(field: keyof Fields, value: string) {
    const nextFields = { ...fields, [field]: value };
    setFields(nextFields);
    edit(nextFields, secretPresent, clearSecret);
  }

  async function retry() {
    const lifetime = life.current.signal;
    setLoad(null);
    try {
      const next = await readConfig(lifetime, deadlineMs);
      if (!lifetime.aborted) {
        setLoaded(next, feedback !== null);
      }
    } catch (error) {
      if (!lifetime.aborted) {
        loadFailed(error);
      }
    }
  }

  async function prepareTest(clientSecret: string) {
    if (!config || busy) {
      return;
    }
    clearFeedback();
    const mustSave = !config.draft || changed;
    if (mustSave && existingSecret && !clientSecret && !clearSecret) {
      refuse("Enter the client secret again, or choose to use a client without a secret.");
      return;
    }
    const lifetime = life.current.signal;
    if (config.active) dispatchFold({ type: "test-started" });
    setBusy(true);
    try {
      let revision = config.draft?.revision;
      let current: Config;
      if (mustSave) {
        const outcome = await writeSettings(configPath, {
          issuer: fields.issuer.trim(),
          clientId: fields.clientId.trim(),
          label: fields.label.trim(),
          clientSecret: clearSecret ? "" : clientSecret,
        }, lifetime, deadlineMs);
        if (outcome.kind === "unconfirmed") {
          uncertain();
          return;
        }
        if (outcome.kind === "refused") {
          refuse(outcome.issue);
          return;
        }
        current = outcome.config;
        revision = outcome.revision;
      } else {
        current = await readConfig(lifetime, deadlineMs);
      }
      if (lifetime.aborted) {
        return;
      }
      setLoaded(current);
      if (current.draft?.revision !== revision) {
        refuse("The sign-in service settings changed. Check them before testing again.", current);
        return;
      }
      setProof(true);
    } catch (error) {
      if (!lifetime.aborted) {
        refuse(toProblemMessage(error, "Couldn’t prepare the test sign-in. Try again."));
      }
    } finally {
      if (!lifetime.aborted) {
        setBusy(false);
      }
    }
  }

  async function enable() {
    if (!(config?.draft && tested) || busy) {
      return;
    }
    clearFeedback();
    const lifetime = life.current.signal;
    setBusy(true);
    try {
      const outcome = await writeSettings(
        enablePath,
        { revision: config.draft.revision },
        lifetime,
        deadlineMs,
        () => setLoad(null)
      );
      if (outcome.kind === "unconfirmed") {
        uncertain();
      } else if (outcome.kind === "refused") {
        if (outcome.issue.code === "stale") setNeedsTest(true);
        refuse(outcome.issue);
      } else {
        setLoaded(outcome.config);
      }
    } catch {
      // Only leaving the page ends a write early; there is nothing left to show.
    } finally {
      if (!lifetime.aborted) {
        setBusy(false);
      }
    }
  }

  /** Turns the service off. A refusal is returned to the turn-off form, which shows it beside the password. */
  async function turnOff(currentPassword: string): Promise<ProviderProblemMessage | null> {
    if (!config?.active || busy) {
      return null;
    }
    clearFeedback();
    const lifetime = life.current.signal;
    setBusy(true);
    try {
      const outcome = await writeSettings(
        disablePath,
        { revision: config.active.revision, currentPassword },
        lifetime,
        deadlineMs,
        () => setLoad(null)
      );
      if (outcome.kind === "unconfirmed") {
        uncertain();
      } else if (outcome.kind === "refused") {
        // The list of people may have changed under the page: show the current one.
        if (outcome.issue.code === "provider_only_people" || outcome.issue.code === "stale") {
          const current = await readConfig(lifetime, deadlineMs);
          if (!lifetime.aborted) {
            setLoaded(current);
          }
        }
        return outcome.issue;
      } else {
        setLoaded(outcome.config);
      }
    } catch (error) {
      if (!lifetime.aborted) {
        loadFailed(error);
      }
    } finally {
      if (!lifetime.aborted) {
        setBusy(false);
      }
    }
    return null;
  }

  return {
    busy,
    changeField,
    changingRegistration,
    clearSecret,
    enable,
    existingSecret,
    feedback: feedback?.value ?? null,
    fields,
    fold,
    load,
    prepareTest,
    proof,
    providerProofLabel,
    retry,
    testFailed: feedback?.testFailed === true,
    tested,
    turnOff,
    toggleFold: (open: boolean) => dispatchFold({ type: "toggled", open, revision: fold.revision }),
    cancelProof: () => {
      setProof(false);
      if (config?.active) dispatchFold({ type: "test-cancelled" });
    },
    changeSecret: (present: boolean) => {
      setSecretPresent(present);
      edit(fields, present, clearSecret);
    },
    changeClearSecret: (clear: boolean) => {
      setClearSecret(clear);
      edit(fields, secretPresent, clear);
    },
  };
}
