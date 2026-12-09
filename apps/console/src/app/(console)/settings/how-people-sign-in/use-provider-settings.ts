// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { z } from "zod";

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
type WritePath = typeof configPath | typeof enablePath;
const unconfirmedMessage = "Couldn’t confirm the change. It may have been saved.";

const testProblems: ReadonlyMap<string, string> = new Map([
  ["provider_admin_required", "Sign in as an admin to test the sign-in service."],
  ["provider_existing_proof_required", "Confirm your current sign-in before testing the new settings."],
  ["provider_password_rate_limited", "Too many attempts. Wait a moment before you try again."],
  ["stale_provider_config", "The provider settings changed since this page opened. Open them again, then test."],
  ["provider_discovery_failed", "The provider’s address didn’t answer. Check the address and try again."],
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
const saveProblems: ReadonlyMap<string, string> = new Map([
  ["invalid_provider_config", "Check the provider address, App ID and name on the button."],
  [
    "provider_only_people",
    "Some people sign in only through the current service. Before you change the provider address or App ID, each of them needs to add a password or be removed.",
  ],
  ["identity_taken", "This sign-in already belongs to someone else here. Test again with your own sign-in."],
  ["stale", "Test sign-in has expired or the settings changed. Test again before saving."],
  [
    "provider_origin_unconfigured",
    "Set an address people can use to reach this server before setting up a sign-in service.",
  ],
  ["provider_origin_mismatch", "Open DataConnect at the server’s configured address to manage the sign-in service."],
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

function providerProblem({ code, configured_origin }: z.infer<typeof errorSchema>["error"], fallback: string) {
  const message = saveProblems.get(code) ?? testProblems.get(code) ?? fallback;
  const configuredOrigin = code === "provider_origin_mismatch" ? safeConfiguredOrigin(configured_origin) : null;
  return new ProviderSettingsError(message, code, configuredOrigin);
}

async function readConfig(signal?: AbortSignal): Promise<Config> {
  const response = await request(configPath, undefined, signal);
  const fallback = "Couldn’t load the sign-in settings. Try again.";
  if (!response.ok) {
    throw await problem(response, fallback);
  }
  const config = configSchema.safeParse(await response.json().catch(() => null));
  if (!config.success) {
    throw new Error(fallback);
  }
  return config.data;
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
};
const writeFallback = {
  [configPath]: "Couldn’t save the sign-in settings. Try again.",
  [enablePath]: "Couldn’t turn on the sign-in service. Try again.",
};

function classifyWrite(path: WritePath, reply: WriteReply | null): WriteAcknowledgement | WriteFailure {
  if (!reply || reply.status >= 500) return { kind: "unconfirmed" };
  if (path === enablePath && reply.status === 204) return { kind: "confirmed" };
  if (path === configPath && reply.status === 201) {
    const revision = revisionSchema.safeParse(reply.body);
    if (revision.success) return { kind: "confirmed", revision: revision.data.revision };
  }
  const refusal = errorSchema.safeParse(reply.body);
  if (refusal.success) {
    const key = `${reply.status} ${refusal.data.error.code}`;
    if (sharedRefusals.has(key) || writeRefusals[path].has(key)) {
      return { kind: "refused", issue: providerProblem(refusal.data.error, writeFallback[path]) };
    }
  }
  return { kind: "unconfirmed" };
}

async function writeSettings(
  path: WritePath,
  payload: object,
  onReadBack?: () => void
): Promise<(WriteAcknowledgement & { config: Config }) | WriteFailure> {
  let reply: WriteReply | null = null;
  try {
    const response = await request(path, payload);
    const { status } = response;
    const body = status === 204 || status >= 500 ? null : await response.json().catch(() => null);
    reply = { status, body };
  } catch {
    // The request may have reached the server even if fetch produced no response.
  }
  const outcome = classifyWrite(path, reply);
  if (outcome.kind !== "confirmed") return outcome;
  onReadBack?.();
  const config = await readConfig().catch(() => null);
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

function initialFeedback(testResult?: string): string | null {
  return testProblems.get(testResult ?? "") ?? null;
}

function clearResultFromAddress() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("test")) {
    return;
  }
  url.searchParams.delete("test");
  window.history.replaceState(window.history.state, "", url);
}

export function useProviderSettings(testResult?: string) {
  const [load, setLoad] = useState<Load>(null);
  const [fields, setFields] = useState<Fields>(() => ({ issuer: "", clientId: "", label: "" }));
  const [secretPresent, setSecretPresent] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const [feedback, setFeedback] = useState<string | ProviderProblemMessage | null>(() => initialFeedback(testResult));
  // The address's test result is read once, on arrival; the first load needs to know whether it was a failure.
  const [arrivedWithTestFailure] = useState(() => initialFeedback(testResult) !== null);
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState(false);
  const [needsTest, setNeedsTest] = useState(false);
  const [fold, dispatchFold] = useReducer(reduceFold, { open: false, revision: 0 });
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
        : { problem: toProblemMessage(error, "Couldn’t load the sign-in settings. Try again."), unconfirmed: false }
    );
  }

  /** The change may or may not have gone through: only reading the settings again can say. */
  function uncertain() {
    unconfirmed.current = true;
    setLoad({ problem: { message: unconfirmedMessage, configuredOrigin: null }, unconfirmed: true });
  }

  useEffect(() => {
    const controller = new AbortController();
    readConfig(controller.signal).then(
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
  }, [arrivedWithTestFailure]);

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
    setFeedback(message);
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
    setLoad(null);
    try {
      setLoaded(await readConfig(), feedback !== null);
    } catch (error) {
      loadFailed(error);
    }
  }

  async function prepareTest(clientSecret: string) {
    if (!config || busy) {
      return;
    }
    clearFeedback();
    const mustSave = !config.draft || changed;
    if (mustSave && existingSecret && !clientSecret && !clearSecret) {
      refuse("Enter the app secret again, or choose to use an app without a secret.");
      return;
    }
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
        });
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
        current = await readConfig();
      }
      setLoaded(current);
      if (current.draft?.revision !== revision) {
        refuse("The provider settings changed. Check them before testing again.", current);
        return;
      }
      setProof(true);
    } catch (error) {
      refuse(toProblemMessage(error, "Couldn’t prepare the test sign-in. Try again."));
    } finally {
      setBusy(false);
    }
  }

  async function enable() {
    if (!(config?.draft && tested) || busy) {
      return;
    }
    clearFeedback();
    setBusy(true);
    try {
      const outcome = await writeSettings(enablePath, { revision: config.draft.revision }, () => setLoad(null));
      if (outcome.kind === "unconfirmed") {
        uncertain();
      } else if (outcome.kind === "refused") {
        if (outcome.issue.code === "stale") setNeedsTest(true);
        refuse(outcome.issue);
      } else {
        setLoaded(outcome.config);
      }
    } finally {
      setBusy(false);
    }
  }

  return {
    busy,
    changeField,
    changingRegistration,
    clearSecret,
    enable,
    existingSecret,
    feedback,
    fields,
    fold,
    load,
    prepareTest,
    proof,
    providerProofLabel,
    retry,
    tested,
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
