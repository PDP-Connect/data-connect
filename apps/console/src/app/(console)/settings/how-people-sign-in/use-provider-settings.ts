// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { TOO_MANY_ATTEMPTS } from "../provider-words.ts";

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

/** A request that has not finished, body included, by now is given up on. */
const DEADLINE_MS = 10_000;

const unconfirmedMessage = "Couldn’t confirm the change. It may have been saved.";
const loadFailedMessage = "Couldn’t load the sign-in settings. Try again.";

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
const dependentSaveRefusal =
  "Some people sign in only through the current service. Before you change the provider address or Client ID, each of them needs to add a password or be removed."
const dependentTurnOffRefusal =
  "Some people sign in only through this service. Each of them needs to add a password or be removed first."
/** The refusals that name people with no way in but the service: the page tells the admin where a password is added. */
export const dependentRefusals: ReadonlySet<string> = new Set([dependentSaveRefusal, dependentTurnOffRefusal])
const saveProblems: ReadonlyMap<string, string> = new Map([
  ["invalid_provider_config", "Check the provider address, Client ID and name on the button."],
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

/** The message for a refusal the server sent; an address mismatch also carries the address to open. */
function refusedMessage(
  messages: ReadonlyMap<string, string>,
  code: string,
  fallback: string,
  configuredOrigin: string | null
): string | ProviderProblemMessage {
  const message = messages.get(code) ?? fallback;
  return code === "provider_origin_mismatch" && configuredOrigin ? { message, configuredOrigin } : message;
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

function readConfig(lifetime: AbortSignal, deadlineMs: number): Promise<Config> {
  return within(
    async (signal) => {
      const response = await request("/config", undefined, signal);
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

/**
 * What a write on this page can come to. Only a refusal the server actually sent is "refused": the settings
 * were not changed. Anything else that goes wrong (no answer in time, a broken connection, an answer that
 * cannot be read) is "unknown": the change may have gone through, so nothing further is written until the
 * settings have been read again.
 */
type Written<T> = { kind: "done"; value: T } | { kind: "refused"; code: string; configuredOrigin: string | null } | { kind: "unknown" };

async function write<T>(
  path: string,
  payload: object,
  lifetime: AbortSignal,
  deadlineMs: number,
  accept: (response: Response) => Promise<T | undefined>
): Promise<Written<T>> {
  try {
    return await within(
      async (signal): Promise<Written<T>> => {
        const response = await request(path, payload, signal);
        if (response.ok) {
          const value = await accept(response);
          return value === undefined ? { kind: "unknown" } : { kind: "done", value };
        }
        const body = errorSchema.safeParse(await response.json().catch(() => null));
        return body.success
          ? {
              kind: "refused",
              code: body.data.error.code,
              configuredOrigin:
                body.data.error.code === "provider_origin_mismatch"
                  ? safeConfiguredOrigin(body.data.error.configured_origin)
                  : null,
            }
          : { kind: "unknown" };
      },
      lifetime,
      deadlineMs,
      unconfirmedMessage
    );
  } catch (error) {
    if (lifetime.aborted) {
      throw error;
    }
    return { kind: "unknown" };
  }
}

function saveDraft(fields: Fields, clientSecret: string, lifetime: AbortSignal, deadlineMs: number) {
  return write(
    "/config",
    {
      issuer: fields.issuer.trim(),
      clientId: fields.clientId.trim(),
      label: fields.label.trim(),
      clientSecret,
    },
    lifetime,
    deadlineMs,
    async (response) => revisionSchema.safeParse(await response.json().catch(() => null)).data?.revision
  );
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

export function useProviderSettings(testResult?: string, deadlineMs: number = DEADLINE_MS) {
  const [load, setLoad] = useState<Load>(null);
  const [fields, setFields] = useState<Fields>(() => ({ issuer: "", clientId: "", label: "" }));
  const [secretPresent, setSecretPresent] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const [feedback, setFeedback] = useState<string | ProviderProblemMessage | null>(() => initialFeedback(testResult));
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState(false);
  const [needsTest, setNeedsTest] = useState(false);
  // Aborted when the page is left; anything still waiting then ends quietly instead of setting state.
  const life = useRef(new AbortController());

  // What is known about the last change, kept on screen until a read of the settings succeeds, so a failed
  // read never replaces "it may have been saved" or "it was turned on" with a plain read error.
  const outcomeNote = useRef<string | null>(null);

  function setLoaded(nextConfig: Config) {
    outcomeNote.current = null;
    setLoad({ config: nextConfig });
    setFields(savedFields(nextConfig));
    setSecretPresent(false);
    setClearSecret(false);
  }

  function loadFailed(error: unknown) {
    const issue = toProblemMessage(error, loadFailedMessage);
    setLoad({
      problem: outcomeNote.current ? { message: outcomeNote.current, configuredOrigin: null } : issue,
      unconfirmed: outcomeNote.current === unconfirmedMessage,
    });
  }

  /** The change may or may not have gone through: only reading the settings again can say. */
  function uncertain() {
    outcomeNote.current = unconfirmedMessage;
    setLoad({ problem: { message: unconfirmedMessage, configuredOrigin: null }, unconfirmed: true });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: the first load runs once; `deadlineMs` is fixed for the page.
  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    readConfig(controller.signal, deadlineMs).then(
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
    const lifetime = life.current.signal;
    setLoad(null);
    try {
      const next = await readConfig(lifetime, deadlineMs);
      if (!lifetime.aborted) {
        setLoaded(next);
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
      setFeedback("Enter the client secret again, or choose to use a client without a secret.");
      return;
    }
    const lifetime = life.current.signal;
    setBusy(true);
    let saved = false;
    try {
      let revision = config.draft?.revision;
      if (mustSave) {
        const written = await saveDraft(fields, clearSecret ? "" : clientSecret, lifetime, deadlineMs);
        if (written.kind === "unknown") {
          uncertain();
          return;
        }
        if (written.kind === "refused") {
          setFeedback(
            refusedMessage(
              new Map([...testProblems, ...saveProblems]),
              written.code,
              "Couldn’t save the sign-in settings. Try again.",
              written.configuredOrigin
            )
          );
          return;
        }
        revision = written.value;
        saved = true;
      }

      const current = await readConfig(lifetime, deadlineMs);
      if (lifetime.aborted) {
        return;
      }
      setLoaded(current);
      if (current.draft?.revision !== revision) {
        setFeedback("The provider settings changed. Check them before testing again.");
        return;
      }
      setProof(true);
    } catch (error) {
      if (!lifetime.aborted) {
        if (saved) {
          // The draft was saved but what is on screen is now out of date, and nothing newer could be read.
          uncertain();
        } else {
          setFeedback(toProblemMessage(error, "Couldn’t prepare the test sign-in. Try again."));
        }
      }
    } finally {
      if (!lifetime.aborted) {
        setBusy(false);
      }
    }
  }

  /** Runs one write; whatever it comes to, the page ends up in a state whose next action is safe. */
  async function settle<T>(
    written: Written<T>,
    lifetime: AbortSignal,
    refusal: (code: string, configuredOrigin: string | null) => Promise<void> | void,
    confirmed: string
  ): Promise<void> {
    if (lifetime.aborted) {
      return;
    }
    if (written.kind === "unknown") {
      // No form, no buttons: only "Check", which reads the saved settings and shows what is really there.
      uncertain();
    } else if (written.kind === "refused") {
      await refusal(written.code, written.configuredOrigin);
    } else {
      outcomeNote.current = confirmed;
      await retry();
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
      const written = await write("/enable", { revision: config.draft.revision }, lifetime, deadlineMs, async () => true);
      await settle(written, lifetime, (code, configuredOrigin) => {
        if (code === "stale") {
          setNeedsTest(true);
        }
        setFeedback(refusedMessage(saveProblems, code, "Couldn’t turn on the sign-in service. Try again.", configuredOrigin));
      }, "The sign-in service is on, but the settings couldn’t be reloaded. Try again to see them.");
    } catch (error) {
      if (!lifetime.aborted) {
        loadFailed(error);
      }
    } finally {
      if (!lifetime.aborted) {
        setBusy(false);
      }
    }
  }

  async function turnOff(currentPassword: string) {
    if (!config?.active || busy) {
      return;
    }
    clearFeedback();
    const lifetime = life.current.signal;
    setBusy(true);
    try {
      const written = await write(
        "/disable",
        { revision: config.active.revision, currentPassword },
        lifetime,
        deadlineMs,
        async () => true
      );
      await settle(written, lifetime, async (code, configuredOrigin) => {
        setFeedback(
          refusedMessage(
            new Map([...saveProblems, ...turnOffProblems]),
            code,
            "Couldn’t turn off the sign-in service. Try again.",
            configuredOrigin
          )
        );
        // The list of people may have changed under the page: show the current one.
        if (code === "provider_only_people" || code === "stale") {
          const current = await readConfig(lifetime, deadlineMs);
          if (!lifetime.aborted) {
            setLoaded(current);
          }
        }
      }, "The sign-in service is off, but the settings couldn’t be reloaded. Try again to see them.");
    } catch (error) {
      if (!lifetime.aborted) {
        loadFailed(error);
      }
    } finally {
      if (!lifetime.aborted) {
        setBusy(false);
      }
    }
  }

  return {
    turnOff,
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
