"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react";
// biome-ignore lint/correctness/noUnresolvedImports: Biome 2.5.5 cannot resolve this pnpm package export; tsc and pnpm Node resolution validate it.
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { type RenameConnectionResult, renameConnectionAction } from "./actions.ts";
import { ACTION_ERROR_COPY } from "./source-detail-copy.ts";
import { Field } from "../../components/field.tsx";
import { Row } from "../../components/row.tsx";
import { Button } from "../../components/button.tsx";

interface Props {
  /**
   * Stable connection selector (`connection_id` / `connector_instance_id`).
   * Null only when the row is a connector-type fallback with no addressable
   * connection yet — rename is disabled in that case.
   */
  connectionId: string | null;
  /**
   * The owner-set label to seed the input with. Empty when the current label
   * is a fallback (bare connector type / registry URL), so the operator
   * starts from a blank field rather than re-typing a meaningless default.
   */
  currentLabel: string;
  /** Connector type name, shown as placeholder guidance (e.g. "Gmail"). */
  typeName: string;
}

/**
 * Inline edit-in-place rename for a connection's `display_name`. A small
 * pencil icon next to the connection name reveals a text field with
 * Save/Cancel; the server action returns a discriminated result so we can
 * toast and refresh in place without a redirect. The stable selector stays
 * `connection_id`; the label is a human-facing alias only.
 */
export function RenameConnection({ connectionId, currentLabel, typeName }: Props) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(currentLabel);
  const [isPending, startTransition] = useTransition();
  const [toast, setToast] = useState<{ tone: "info" | "error"; message: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Re-seed the field whenever the server-confirmed label changes (e.g. a
  // successful rename revalidates the page and feeds a new currentLabel).
  useEffect(() => {
    setValue(currentLabel);
  }, [currentLabel]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  useEffect(() => {
    if (!toast) {
      return;
    }
    const id = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(id);
  }, [toast]);

  const cancel = useCallback(() => {
    setEditing(false);
    setValue(currentLabel);
    setToast(null);
  }, [currentLabel]);

  const submit = useCallback(() => {
    setToast(null);
    startTransition(async () => {
      const res: RenameConnectionResult = await renameConnectionAction(connectionId, value);
      if (res.ok === true) {
        setEditing(false);
        setToast({ message: `Renamed to "${res.display_name}"`, tone: "info" });
        router.refresh();
        return;
      }
      setToast({ message: res.message, tone: "error" });
    });
  }, [connectionId, router, value]);

  if (connectionId === null) {
    return null;
  }

  // GRAMMAR.md 4: Rename is a row ("Rename" / "The name shown in DataConnect"); pressing it opens the
  // one field under it.
  return (
    <Row expanded={editing} label="rename" name="Rename" onClick={() => (editing ? cancel() : setEditing(true))} second="Change the name shown in DataConnect." testId="rename-connection">
      {editing || toast ? <>
        {editing ? (
          <form
            className="rr-g-form"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <Field id="rename-connection-input" label="Data source name">
              <IcInput
                aria-label="Data source name"
                disabled={isPending}
                id="rename-connection-input"
                maxLength={200}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    cancel();
                  }
                }}
                placeholder={`e.g. ${typeName} · personal`}
                ref={inputRef}
                value={value}
              />
            </Field>
            <div className="rr-g-form__submit">
              <Button tone="filled" disabled={isPending || !value.trim()} type="submit">
                {isPending ? "Saving…" : "Save"}
              </Button>
              <Button tone="outlined" disabled={isPending} onClick={cancel} type="button">
                Cancel
              </Button>
            </div>
          </form>
        ) : null}
        {toast ? <Toast message={toast.message} tone={toast.tone} /> : null}
      </> : null}
    </Row>
  );
}

function Toast({ message, tone }: { message: string; tone: "info" | "error" }) {
  return (
    <div
      className="rr-g-second"
      role={tone === "error" ? "alert" : "status"}
    >
      {tone === "error" ? (
        <>
          {ACTION_ERROR_COPY}
          <details className="mt-1 text-muted-foreground">
            <summary className="cursor-pointer">What went wrong</summary>
            <code className="mt-1 block break-words font-mono text-xs">{message}</code>
          </details>
        </>
      ) : message}
    </div>
  );
}
