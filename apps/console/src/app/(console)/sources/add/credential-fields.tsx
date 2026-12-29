"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { fieldLabelWords, helpAddressLabel, splitHelpText } from "./credential-help.ts";
import { IcInput } from "@pdpp/brand-react";
import { type ReactNode, useState } from "react";
import { extraCopy, signInCopy } from "./connect-copy.ts";
import type { DataHome } from "./data-home.ts";
import { Field } from "../../components/field.tsx";
import { OpenExternalLink } from "../../components/open-external-link.tsx";

const HELP_URL = /https:\/\/[^\s<>"'()[\]]+/g;

function helpWithLinks(text: string): ReactNode {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(HELP_URL)) {
    const href = match[0].replace(/[.,;:!?]+$/, "");
    // Inside a setup sentence a web address is drawn as the address alone; "Open" is for a button that stands by itself.
    const label = helpAddressLabel(href);
    parts.push(text.slice(end, match.index));
    parts.push(label ? (
      <OpenExternalLink className="rr-g-inline underline" href={href} key={match.index} rel="noopener noreferrer" target="_blank">
        {label}
      </OpenExternalLink>
    ) : null);
    end = match.index + href.length;
  }
  return parts.length ? [...parts, text.slice(end)] : text;
}

/** One field the service names, as the server describes it. */
export interface CredentialFieldSpec {
  readonly autocomplete: string | null;
  readonly defaultValue?: string;
  /** What to type, in the manifest's own words; shown under the label. */
  readonly helpText?: string | null;
  readonly label: string;
  readonly name: string;
  readonly placeholder: string | null;
  readonly required: boolean;
  readonly secret: boolean;
  readonly type: "email" | "password" | "text";
}

/** The fields the service names, each with its own label and nothing else. */
export function CredentialFields({
  errorId,
  fields,
  idPrefix,
  required,
}: {
  /** Set when the form was rejected: the id of the alert that says why. */
  errorId?: string | undefined;
  fields: readonly CredentialFieldSpec[];
  idPrefix: string;
  /** Whether the browser should block an empty submit. */
  required: boolean;
}) {
  return (
    <div className="rr-g-form" data-testid="credential-fields">
      {fields.map((field) => {
        const help = field.helpText ? splitHelpText(field.helpText) : null;
        return (
          <Field
            help={help ? (
              <>
                <span id={`${idPrefix}-${field.name}-help`}>
                  {helpWithLinks(help.short)}
                  {help.more ? <span className="rr-g-second"> {helpWithLinks(help.more)}</span> : null}
                </span>
              </>
            ) : undefined}
            id={`${idPrefix}-${field.name}`}
            key={field.name}
            label={<>{fieldLabelWords(field.label, field.name)}{field.required === false ? <span className="rr-g-second"> optional</span> : null}</>}
          >
            <IcInput
              aria-describedby={[help ? `${idPrefix}-${field.name}-help` : null, errorId ?? null].filter(Boolean).join(" ") || undefined}
              aria-invalid={errorId ? true : undefined}
              autoComplete={field.autocomplete ?? (field.secret ? "off" : undefined)}
              defaultValue={field.secret ? undefined : field.defaultValue}
              id={`${idPrefix}-${field.name}`}
              name={field.name}
              placeholder={field.placeholder ?? undefined}
              required={required && field.required}
              type={field.type}
            />
          </Field>
        );
      })}
    </div>
  );
}

/**
 * Sign-in details that are optional: no fields at first. The choice "Save my
 * sign-in so DataConnect can sign in again without me" reveals them.
 */
export function OptionalSignIn({
  checkboxName,
  errorId,
  extra,
  fields,
  home,
  initiallySaving = false,
  name,
}: {
  checkboxName: string;
  /** Set when the form was rejected: the id of the alert that says why. */
  errorId?: string | undefined;
  /** Set when these values are an extra, not a sign-in: the connector's own words for them. */
  extra?: { readonly label: string; readonly description: string | null } | undefined;
  fields: readonly CredentialFieldSpec[];
  /** Where the saved sign-in lives, in the same words as the top of the page. */
  home: DataHome;
  initiallySaving?: boolean;
  name: string;
}) {
  const [saving, setSaving] = useState(initiallySaving);
  return (
    <div className="rr-g-form" data-testid="optional-sign-in">
      <label className="rr-g-check" htmlFor="save-sign-in">
        <input
          checked={saving}
          id="save-sign-in"
          name={checkboxName}
          onChange={(event) => setSaving(event.currentTarget.checked)}
          type="checkbox"
          value="1"
        />
        <span>{extra ? extra.label : signInCopy.saveSignIn}</span>
      </label>
      {saving ? (
        <>
          {extra?.description ? <p className="rr-g-second">{extra.description}</p> : null}
          <CredentialFields errorId={errorId} fields={fields} idPrefix="sign-in" required={false} />
          <p className="rr-g-second">{extra ? extraCopy.storage : signInCopy.storage(name, home)}</p>
        </>
      ) : null}
    </div>
  );
}
