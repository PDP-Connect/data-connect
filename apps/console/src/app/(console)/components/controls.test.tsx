// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Field } from "./field.tsx";
import { OpenExternalLink } from "./open-external-link.tsx";
import { Input } from "@pdpp/operator-ui/ui/input";
import React from "react";
import { Select } from "../../../components/ui/select.tsx";

// The shared UI package is compiled outside this app's tsconfig, so its JSX reads a global React.
Object.assign(globalThis, { React });

test("the existing Input keeps its label association and accepts a search class when requested", () => {
  const text = renderToStaticMarkup(
    <Field id="fixture-name" label="Name">
      <Input id="fixture-name" name="name" required />
    </Field>
  );
  assert.match(text, /for="fixture-name"/u);
  assert.match(text, /<input\b[^>]*\bid="fixture-name"/u);
  const search = renderToStaticMarkup(<Input type="search" name="q" className="rr-s-filter__input" />);
  assert.match(search, /rr-s-filter__input/u);
  assert.match(search, /name="q"/u);
});

test("the existing Select renders native options and keeps its initial selection", () => {
  const html = renderToStaticMarkup(
    <Field id="fixture-method" label="Choose">
      <Select defaultValue="second" id="fixture-method" name="method">
        <option value="first">First</option>
        <option value="second">Second</option>
      </Select>
    </Field>
  );
  assert.match(html, /for="fixture-method"/u);
  assert.match(html, /<select\b[^>]*\bname="method"/u);
  assert.match(html, /<option\b[^>]*selected=""[^>]*>Second<\/option>/u);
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
