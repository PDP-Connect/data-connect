// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The confirmation page of an assistant says when it must ask again, and nothing when it does not have to. */

import assert from "node:assert/strict";
import test from "node:test";
import { escapeHtml } from "../server/hosted-ui.ts";
import { type ConsentUiRenderer, renderHostedMcpDecisionReview } from "../server/routes/as-consent-ui-helpers.ts";
import { approvalCopies } from "../vendor/display/src/identity/approval-words.ts";

const ui: ConsentUiRenderer = {
  escapeHtml,
  renderActionRow: () => "",
  renderHostedDocument: ({ body }) => body,
  renderKeyValueList: () => "",
  renderPageIntro: () => "",
  renderResultState: ({ body }) => body,
  renderSurface: ({ children }) => children,
};

test("the confirmation page of an assistant says when it must ask again", () => {
  const app = "Example App";
  const page = (over: { renewal?: string }) =>
    renderHostedMcpDecisionReview(
      {
        client: {
          clientFacts: [],
          displayName: app,
          domainLabel: null,
          isUnverified: true,
          monogram: "EA",
          policyLinks: [],
          protocolFacts: [],
          selfDescribedName: null,
          titleName: app,
          verifiedDomain: null,
        },
        duration: "Until you remove it",
        hidden: [],
        keep: approvalCopies(app),
        returnTo: "https://app.example",
        sources: [{ name: "Mail", streams: [{ name: "messages" }] }],
        ...over,
      },
      "Example",
      ui
    );
  assert.match(page({ renewal: "It must ask you again." }), /<p data-approval-renewal>It must ask you again\.<\/p>/);
  assert.doesNotMatch(page({}), /data-approval-renewal/);
});
