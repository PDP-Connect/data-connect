// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../../components/pending-button.tsx";
import { IcInput } from "@pdpp/brand-react";
import { joinList } from "@pdpp/display/plain-words";
import type { ProviderAppConfigGroup } from "../../lib/ref-client.ts";
import { Field } from "../../components/field.tsx";
import { RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { ENCRYPTION_KEY_SETTING } from "../../lib/web-push-availability.ts";


// One field within a group's single form. Only `label` is ever rendered — the
// field's underlying logical key travels as part of the input `name` so the
// action can address it on submit, but no env-var name or stored value
// reaches this component at all (the ref-client response never carries
// either). Leaving the input blank on an already-configured field means
// "keep the existing value" — the placeholder says so explicitly, and the
// input has no `defaultValue`, so a stored value is never round-tripped into
// the DOM for the owner (or anyone reading a page source dump) to see.
function FieldInput({ field, keyMissing }: { field: ProviderAppConfigGroup["logical_keys"][number]; keyMissing: boolean }) {
  return (
    <Field
      help={
        field.configured ? (
          "Configured"
        ) : (
          <StateMark tone="attention">
            {field.unreadable
              ? keyMissing
                ? "The saved value can’t be read without the encryption key."
                : "The saved value can’t be read any more. Enter it again."
              : "Missing"}
          </StateMark>
        )
      }
      id={`field-${field.logical_key}`}
      label={field.label}
    >
      <IcInput
        autoComplete="off"
        id={`field-${field.logical_key}`}
        name={`field_${field.logical_key}`}
        placeholder={field.configured ? "Leave blank to keep the current value" : "Enter value"}
        type={field.secret ? "password" : "text"}
      />
    </Field>
  );
}

// One form per identity group, submitted atomically. First setup and later
// rotation are the same form: on first setup the owner fills in every field;
// on rotation, blank fields keep their existing stored value and only the
// fields the owner actually typed into are replaced.
//
// `group.identity_group` (the opaque manifest grouping token) travels ONLY as
// the hidden input's `value` — required so the server action can address
// which group to write — and as the React `key` on the outer list item in
// page.tsx. It must never appear in this component's visible text content.
// `group.provider_identity_label` and the names in `group.connectors` are the
// only group-level copy ever rendered. See identity-display.test.ts for the rendered-DOM proof.
//
// `action` is injected rather than importing `setProviderAppConfigAction`
// directly: that action lives in a `"use server"` module which transitively
// imports `server-only` (via owner-token.ts), so importing it here would
// make this component unrenderable outside a Next.js server runtime —
// including in identity-display.test.ts, which renders this component for
// real with `react-dom/server`.
export function GroupForm({
  action,
  group,
}: {
  action: (formData: FormData) => void | Promise<void>;
  group: ProviderAppConfigGroup;
}) {
  const allConfigured = group.logical_keys.every((field) => field.configured);
  return (
    <RowGroup label={group.provider_identity_label}>
      <form action={action} className="rr-g-form">
        <input name="identity_group" type="hidden" value={group.identity_group} />
        <input name="sign_in_version" type="hidden" value={group.sign_in_version ?? ""} />
        <p>Used by {joinList(group.connectors, "en")}.</p>
        {/* The data source chooses the name above; only the host says where the details really go. */}
        <p>
          {group.sign_in_host ? (
            <>
              When someone signs in, these details go to <strong>{group.sign_in_host}</strong>.
            </>
          ) : (
            <StateMark tone="attention">
              These details can’t be saved now, because it is not clear which address gets them. Remove the data source you do not trust, or install it again from the catalog.
            </StateMark>
          )}
        </p>
        {group.encryption_key_missing ? (
          <p>
            <StateMark tone="attention">
              These details can’t be saved now, because the server has no encryption key. Set {ENCRYPTION_KEY_SETTING}, to the key used before if there was one, then restart the server.
            </StateMark>
          </p>
        ) : null}
        {group.logical_keys.map((field) => (
          <FieldInput field={field} key={field.logical_key} keyMissing={group.encryption_key_missing} />
        ))}
        <div className="rr-g-form__submit">
          <PendingButton tone="outlined" type="submit" pendingLabel="Saving…">
            {allConfigured ? "Update" : "Save"}
          </PendingButton>
        </div>
      </form>
    </RowGroup>
  );
}
