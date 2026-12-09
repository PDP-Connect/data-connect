// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

const rule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("invite") }),
  z.object({ kind: z.literal("anyone") }),
  z.object({ kind: z.literal("groups"), groups: z.array(z.string()) }),
]);
const admissionSchema = z.object({
  revision: z.string().min(1),
  label: z.string(),
  rule,
  groupsClaim: z.string(),
  groupsSent: z.enum(["sent", "not_sent", "unknown"]),
  seenGroups: z.array(z.string()),
  turnedAway: z.array(
    z.object({
      name: z.string().nullable(),
      reason: z.enum(["not_invited", "not_in_group", "no_groups", "groups_unreadable", "not_let_back"]),
      groups: z.array(z.string()),
      at: z.string(),
    })
  ),
  notLetBack: z.array(z.object({ id: z.string(), name: z.string(), removedAt: z.string() })),
  joiningReady: z.boolean(),
});
const previewSchema = z.object({
  preview: z.object({
    you: z.enum(["joins", "not", "unknown"]).nullable(),
    joins: z.array(z.string()),
    not: z.array(z.string()),
    unknown: z.array(z.string()),
  }),
  suggestions: z.array(z.object({ typed: z.string(), seen: z.string() })),
});
const errorSchema = z.object({ error: z.object({ code: z.string() }) });

export type Admission = z.infer<typeof admissionSchema>;
export type Choice = Admission["rule"]["kind"];
export type Preview = z.infer<typeof previewSchema>;

const base = "/owner/provider/admission";
const loadFailed = "Couldn’t load who can join. Try again.";
const saveFailed = "Couldn’t save who can join. Try again.";
const refusals: ReadonlyMap<string, string> = new Map([
  ["stale_provider_config", "The sign-in settings changed since this page opened. Open them again, then save."],
  ["provider_sends_no_groups", "Your own sign-in hasn’t shown that the service sends groups under this claim name."],
  [
    "joining_not_ready",
    "Nobody can join without an invitation yet. First, in People, press Invite someone and finish the check.",
  ],
  ["invalid_admission_rule", "Type at least one group name, each under 256 characters."],
]);

function call(path: string, body?: object): Promise<Response> {
  return fetch(path, {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    ...(body
      ? {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : { headers: { Accept: "application/json" } }),
  });
}

/** Group names as typed: separated by commas or new lines. The server trims and drops blanks and repeats. */
export function typedGroups(text: string): string[] {
  return text.split(/[,\n]/u).map((name) => name.trim()).filter(Boolean);
}

async function readAdmission(): Promise<Admission | null> {
  try {
    const response = await call(base);
    const parsed = admissionSchema.safeParse(response.ok ? await response.json() : null);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function ruleBody(choice: Choice, groupsText: string, groupsClaim: string) {
  return choice === "groups"
    ? { rule: choice, groups: typedGroups(groupsText), groupsClaim }
    : { rule: choice, groupsClaim };
}

/** "Who can join" (R26): the saved rule, the choice being edited, its preview from the server, and saving it. */
export function useWhoCanJoin() {
  const [admission, setAdmission] = useState<Admission | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [choice, setChoice] = useState<Choice>("invite");
  const [groupsText, setGroupsText] = useState("");
  const [claim, setClaim] = useState("groups");
  const [answered, setPreview] = useState<{ key: string; data: Preview | null } | null>(null);
  const [confirmingAnyone, setConfirmingAnyone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const apply = useCallback((loaded: Admission | null) => {
    if (!loaded) {
      setProblem(loadFailed);
      return;
    }
    setProblem(null);
    setAdmission(loaded);
    setChoice(loaded.rule.kind);
    setGroupsText(loaded.rule.kind === "groups" ? loaded.rule.groups.join(", ") : "");
    setClaim(loaded.groupsClaim);
  }, []);

  useEffect(() => {
    readAdmission().then(apply);
  }, [apply]);

  async function load() {
    apply(await readAdmission());
  }

  // The preview is the server's: the same decision a sign-in gets, run on what it already holds, for the claim name
  // shown now (groups read under another name are not known). An answer is shown only while it is for what the page
  // shows now.
  const previewKey =
    admission && choice !== "invite" && !(choice === "groups" && typedGroups(groupsText).length === 0)
      ? JSON.stringify(ruleBody(choice, groupsText, claim))
      : null;
  const latest = useRef<string | null>(null);
  useEffect(() => {
    latest.current = previewKey;
    if (previewKey === null) return;
    const keep = (data: Preview | null) => {
      // An older answer that arrives late never replaces the newest one.
      if (latest.current === previewKey) setPreview({ key: previewKey, data });
    };
    call(`${base}/preview`, JSON.parse(previewKey) as object)
      .then(async (response) => previewSchema.safeParse(response.ok ? await response.json() : null))
      .then((parsed) => keep(parsed.success ? parsed.data : null))
      .catch(() => keep(null));
  }, [previewKey]);
  const preview = previewKey !== null && answered?.key === previewKey ? answered.data : null;

  function choose(next: Choice) {
    setChoice(next);
    setConfirmingAnyone(false);
    setFeedback(null);
    setSaved(false);
  }

  function changeGroups(text: string) {
    setGroupsText(text);
    setSaved(false);
  }

  function takeSuggestion(typed: string, seen: string) {
    setGroupsText(typedGroups(groupsText).map((name) => (name === typed ? seen : name)).join(", "));
  }

  function addSeen(name: string) {
    const names = typedGroups(groupsText);
    if (!names.includes(name)) setGroupsText([...names, name].join(", "));
  }

  async function save() {
    if (!admission || busy) return;
    // "Anyone {service} lets in" needs a second press on a button that says what it does.
    if (choice === "anyone" && !confirmingAnyone) {
      setConfirmingAnyone(true);
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const response = await call(base, {
        revision: admission.revision,
        ...ruleBody(choice, groupsText, claim),
        ...(choice === "anyone" ? { confirmAnyone: true } : {}),
      });
      if (response.ok) {
        setConfirmingAnyone(false);
        setSaved(true);
        await load();
        return;
      }
      const parsed = errorSchema.safeParse(await response.json().catch(() => null));
      setFeedback((parsed.success && refusals.get(parsed.data.error.code)) || saveFailed);
    } catch {
      setFeedback(saveFailed);
    } finally {
      setBusy(false);
    }
  }

  async function allowAgain(id: string) {
    if (!admission || busy) return;
    setBusy(true);
    try {
      // Bound to the service this page shows; the server refuses it once another is active.
      const response = await call(`${base}/allow-again`, { id, revision: admission.revision });
      if (!response.ok) {
        const parsed = errorSchema.safeParse(await response.json().catch(() => null));
        setFeedback((parsed.success && refusals.get(parsed.data.error.code)) || saveFailed);
      }
      await load();
    } catch {
      setFeedback(saveFailed);
    } finally {
      setBusy(false);
    }
  }

  return {
    admission,
    problem,
    retry: load,
    choice,
    choose,
    groupsText,
    changeGroups,
    claim,
    changeClaim: setClaim,
    preview,
    takeSuggestion,
    addSeen,
    confirmingAnyone,
    busy,
    feedback,
    saved,
    save,
    allowAgain,
  };
}
