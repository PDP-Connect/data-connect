// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Field } from "./field.tsx";
import { OpenExternalLink } from "./open-external-link.tsx";
import { SelectInput } from "./select-input.tsx";
import { TextInput } from "./text-input.tsx";

test("search keeps the native name and the exact filter input class", () => {
  const input = { defaultValue: "Ada", name: "q", placeholder: "Find a record" };
  // Existing filter row: apps/console/src/app/(console)/components/filter-line.tsx:33–36.
  assert.equal(
    renderToStaticMarkup(<TextInput {...input} type="search" />),
    renderToStaticMarkup(<input {...input} className="rr-s-filter__input" type="search" />)
  );
});

test("an ordinary text field keeps its label association without injecting a search class", () => {
  const input = { autoComplete: "off", id: "invite-person-name", maxLength: 100, name: "invite-name", required: true };
  // Existing plain input in Field: apps/console/src/app/(console)/settings/people/people-invite.tsx:270–272.
  assert.equal(
    renderToStaticMarkup(
      <Field id={input.id} label="Name">
        <TextInput {...input} />
      </Field>
    ),
    renderToStaticMarkup(
      <Field id={input.id} label="Name">
        <input {...input} />
      </Field>
    )
  );
});

test("a native select inside Field keeps its options and initial selection", () => {
  const options = (
    <>
      <option value="password">Password</option>
      <option value="provider">Provider</option>
    </>
  );
  // Existing native select in Field: apps/console/src/app/(console)/settings/how-people-sign-in/provider-settings.tsx:250–259.
  assert.equal(
    renderToStaticMarkup(
      <Field id="provider-proof-method" label="Confirm with">
        <SelectInput defaultValue="provider" id="provider-proof-method">
          {options}
        </SelectInput>
      </Field>
    ),
    renderToStaticMarkup(
      <Field id="provider-proof-method" label="Confirm with">
        <select defaultValue="provider" id="provider-proof-method">
          {options}
        </select>
      </Field>
    )
  );
});

test("the existing external link keeps the ordinary anchor and new-tab relationship", () => {
  // Existing usage: apps/console/src/app/(console)/sources/add/connect-bodies.tsx:173–179.
  const href = "https://example.com/help";
  const props = {
    className: "underline decoration-dotted underline-offset-4",
    rel: "noopener noreferrer",
    target: "_blank",
  };
  assert.equal(
    renderToStaticMarkup(
      <OpenExternalLink href={href} {...props}>
        Help
      </OpenExternalLink>
    ),
    renderToStaticMarkup(
      <a href={href} {...props}>
        Help
      </a>
    )
  );
});
