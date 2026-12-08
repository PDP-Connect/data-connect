// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { useEffect, useRef, useState } from "react";
import { z } from "zod";

const slot = z.object({
  issuer: z.string(),
  clientId: z.string(),
  hasClientSecret: z.boolean(),
  label: z.string(),
  revision: z.string(),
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
const base = "/owner/provider";
const unconfirmedMessage = "Couldn’t confirm the change. It may have been saved.";

const testProblems: ReadonlyMap<string, string> = new Map([
  ["provider_admin_required", "Sign in as an admin to test the sign-in service."],
  ["provider_existing_proof_required", "Confirm your current sign-in before testing the new settings."],
  ["provider_password_rate_limited", "Too many attempts. Wait a moment before you try again."],
  ["stale_provider_config", "The provider settings changed. Check them before testing again."],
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

const turnOffProblems: ReadonlyMap<string, string> = new Map([
  [
    "provider_only_people",
    "Some people sign in only through this service. Each of them needs to add a password or be removed first.",
  ],
  ["stale", "The sign-in settings changed. Check them and try again."],
  ["provider_link_password_required", "That password didn’t match. Try again."],
  ["provider_password_rate_limited", "Too many attempts. Wait a moment before you try again."],
]);

function savedFields(config: Config): Fields {
  const candidate = config.draft ?? config.active;
  return {
    issuer: candidate?.issuer ?? "",
    clientId: candidate?.clientId ?? "",
    label: candidate?.label ?? "Pocket ID",
  };
}

function difference(left: Fields, right: Fields): boolean {
  return left.issuer !== right.issuer || left.clientId !== right.clientId || left.label !== right.label;
}

function request(path: string, payload?: object, signal?: AbortSignal) {
  return fetch(`${base}${path}`, {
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
  const parsed = errorSchema.safeParse(await response.json().catch(() => null));
  const code = parsed.success ? parsed.data.error.code : "";
  const message = saveProblems.get(code) ?? testProblems.get(code) ?? fallback;
  const configuredOrigin =
    code === "provider_origin_mismatch" && parsed.success
      ? safeConfiguredOrigin(parsed.data.error.configured_origin)
      : null;
  return new ProviderSettingsError(message, code, configuredOrigin);
}

async function readConfig(signal?: AbortSignal): Promise<Config> {
  const response = await request("/config", undefined, signal);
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

/** A write was sent and may have been saved, but its result could not be read. */
class UnconfirmedWrite extends Error {}

async function saveDraft(fields: Fields, clientSecret: string): Promise<string> {
  const saved = await request("/config", {
    issuer: fields.issuer.trim(),
    clientId: fields.clientId.trim(),
    label: fields.label.trim(),
    clientSecret,
  });
  if (!saved.ok) {
    throw await problem(saved, "Couldn’t save the sign-in settings. Try again.");
  }
  const result = revisionSchema.safeParse(await saved.json().catch(() => null));
  if (!result.success) {
    throw new UnconfirmedWrite(unconfirmedMessage);
  }
  return result.data.revision;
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
  const [fields, setFields] = useState<Fields>(() => ({ issuer: "", clientId: "", label: "Pocket ID" }));
  const [secretPresent, setSecretPresent] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const [feedback, setFeedback] = useState<string | ProviderProblemMessage | null>(() => initialFeedback(testResult));
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState(false);
  const [needsTest, setNeedsTest] = useState(false);
  // Set while a change may have been saved; kept on screen until a read of the settings succeeds, so a failed
  // read never replaces "it may have been saved" with a plain read error.
  const unconfirmed = useRef(false);
  const [turnOffFeedback, setTurnOffFeedback] = useState<string | ProviderProblemMessage | null>(null);

  function setLoaded(nextConfig: Config) {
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
          setLoaded(nextConfig);
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          loadFailed(error);
        }
      }
    );
    return () => controller.abort();
  }, []);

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

  function changeField(field: keyof Fields, value: string) {
    setFields((current) => ({ ...current, [field]: value }));
    clearFeedback();
  }

  async function retry() {
    setLoad(null);
    try {
      setLoaded(await readConfig());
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
      setFeedback("Enter the app secret again, or choose to use an app without a secret.");
      return;
    }
    setBusy(true);
    try {
      const revision = mustSave ? await saveDraft(fields, clearSecret ? "" : clientSecret) : config.draft?.revision;

      const current = await readConfig();
      setLoaded(current);
      if (current.draft?.revision !== revision) {
        setFeedback("The provider settings changed. Check them before testing again.");
        return;
      }
      setProof(true);
    } catch (error) {
      if (error instanceof UnconfirmedWrite) {
        uncertain();
        return;
      }
      setFeedback(toProblemMessage(error, "Couldn’t prepare the test sign-in. Try again."));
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
      const saved = await request("/enable", { revision: config.draft.revision });
      if (!saved.ok) {
        const issue = await problem(saved, "Couldn’t turn on the sign-in service. Try again.");
        if (issue.code === "stale") {
          setNeedsTest(true);
        }
        setFeedback(toProblemMessage(issue, "Couldn’t turn on the sign-in service. Try again."));
        return;
      }
      await retry();
    } catch {
      // No form, no buttons: only "Check", which reads the saved settings and shows what is really there.
      uncertain();
    } finally {
      setBusy(false);
    }
  }

  async function turnOff(currentPassword: string) {
    if (!config?.active || busy) {
      return;
    }
    setTurnOffFeedback(null);
    setBusy(true);
    try {
      let response: Response;
      try {
        response = await request("/disable", { revision: config.active.revision, currentPassword });
      } catch {
        // No form, no buttons: only "Check", which reads the saved settings and shows what is really there.
        uncertain();
        return;
      }
      if (!response.ok) {
        const fallback = "Couldn’t turn off the sign-in service. Try again.";
        const issue = await problem(response, fallback);
        setTurnOffFeedback(
          turnOffProblems.get(issue.code) ?? (issue.configuredOrigin ? toProblemMessage(issue, fallback) : fallback)
        );
        // The list of people may have changed under the page: show the current one.
        if (issue.code === "provider_only_people" || issue.code === "stale") {
          try {
            setLoaded(await readConfig());
          } catch (error) {
            loadFailed(error);
          }
        }
        return;
      }
      await retry();
    } finally {
      setBusy(false);
    }
  }

  return {
    turnOff,
    turnOffFeedback,
    busy,
    changeField,
    changingRegistration,
    clearSecret,
    enable,
    existingSecret,
    feedback,
    fields,
    load,
    prepareTest,
    proof,
    providerProofLabel,
    retry,
    tested,
    cancelProof: () => setProof(false),
    changeSecret: (present: boolean) => {
      setSecretPresent(present);
      clearFeedback();
    },
    changeClearSecret: (clear: boolean) => {
      setClearSecret(clear);
      clearFeedback();
    },
  };
}
