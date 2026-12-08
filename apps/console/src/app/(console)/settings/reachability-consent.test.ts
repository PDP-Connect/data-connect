// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import type { Action as SetupAction } from "@tnunamak/gozar";
import { projectAction, projectCandidate } from "pdpp-reference-implementation/reachability-projection";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fixture from "../../../../../../reference-implementation/test/fixtures/reachability/configuration.json" with {
  type: "json",
};
import { ConsentDisclosures, ConsentFacts, PlainDisclosure, SetupApprovalCard } from "./reachability-consent.tsx";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { AllowCard, TurnOnCard } from "./turn-on.tsx";

// The shared Button (vendored, classic JSX runtime) reads the React global while rendering.
Object.assign(globalThis, { React });

test("the approval disclosure uses the supplied language and zone on first render", () => {
  const markup = renderToStaticMarkup(createElement(PersonDateProvider, {
    settings: { language: "de-DE", zone: "America/Chicago" },
    children: createElement(PlainDisclosure, { value: { summary: "Ends 2024-12-07T02:00:00Z" } }),
  }));
  assert.match(markup, /Ends 6\. Dez\. 2024, 20:00/);
  assert.doesNotMatch(markup, /Dec 7|2:00 AM/);
});

const turnOnCard = (candidate: ReturnType<typeof projectCandidate>) =>
  createElement(TurnOnCard, { review: { id: "review-1", kind: "route", candidate }, busy: false, changed: null, onTurnOn: () => {} });

const base = fixture.configuration.actions[0] as SetupAction;
const { consent: _baseConsent, step: _step, review: _review, ...actionDisclosure } = base;
const routeScope = {
  kind: "route" as const,
  registryId: "registry-one",
  scopeId: "scope-one",
  providerId: base.consent!.scope.providerId,
  configurationRevision: "revision-one",
  query: {
    usage: { kind: "attached" as const },
    reach: "this-device" as const,
    transport: "tcp" as const,
    target: "fixture-target",
    expectedOrigin: null,
  },
};

test("setup card renders only the action snapshot and ignores differing inventory facts", () => {
  const fact = {
    id: "new-fact",
    label: "Action-only disclosure",
    group: "new-group",
    known: true as const,
    value: "long value ".repeat(200),
    affectsConsent: true,
    source: "fixture",
    asOf: null,
  };
  const action = projectAction({
    ...base,
    consent: { ...base.consent!, facts: [fact], disclosures: { action: actionDisclosure } },
  });
  const props = { action, onApprove: () => {}, inventoryFacts: [{ ...fact, label: "Inventory-only disclosure" }] };
  const html = renderToStaticMarkup(createElement(SetupApprovalCard, props));
  assert.ok(html.includes(fact.label));
  assert.ok(html.includes(fact.value));
  assert.ok(!html.includes("Inventory-only disclosure"));
});

test("missing action snapshot blocks setup approval even if inventory facts exist", () => {
  const { consent: _consent, ...bare } = base;
  const props = {
    action: projectAction(bare),
    onApprove: () => {},
    inventoryFacts: [{ label: "Unrelated inventory fact" }],
  };
  const html = renderToStaticMarkup(createElement(SetupApprovalCard, props));
  assert.match(html, /couldn.{1,6}t load this service.{1,6}s details/);
  assert.match(html, /disabled=""/);
  assert.ok(!html.includes("Unrelated inventory fact"));
});

test("setup card shows all typed disclosure groups from the action snapshot", () => {
  const disclosures = {
    action: {
      ...actionDisclosure,
      effects: {
        writes: ["fixture storage", "full disclosure ".repeat(200)],
        networkOrigins: [],
        requiresPrivilege: false,
        restartRequired: false,
      },
      artifact: {
        url: "https://fixture.invalid/archive",
        sha256: "a".repeat(64),
        platform: "fixture",
        architecture: "fixture",
      },
    },
  };
  const action = projectAction({ ...base, consent: { ...base.consent!, facts: [], disclosures } });
  const html = renderToStaticMarkup(createElement(SetupApprovalCard, { action, onApprove: () => {} }));
  for (const text of [
    "Effects",
    "fixture storage",
    "full disclosure ".repeat(200),
    "Artifact",
    "Requires privilege",
    "false",
    "Sha256",
    "a".repeat(64),
  ]) {
    assert.ok(html.includes(text));
  }
});

const timeStatingConditions = ["Logs retained for 30 days", "Free for 7 days, then costs $10", "the plan limits a session to 15 minutes"];

test("setup approval shows time-stating conditions from facts alone", () => {
  const facts = timeStatingConditions.map((value, index) => ({
    id: `address-conditions-${index}`,
    label: "address conditions",
    group: "address",
    known: true as const,
    value,
    affectsConsent: true,
    source: "fixture",
    asOf: null,
  }));
  const action = projectAction({ ...base, consent: { ...base.consent!, facts, disclosures: { action: actionDisclosure } } });
  const html = renderToStaticMarkup(createElement(SetupApprovalCard, { action, onApprove: () => {} }));
  for (const text of timeStatingConditions) {
    assert.ok(html.includes(text), `"${text}" is shown`);
  }
});

test("turn on card Details show time-stating conditions from disclosures alone", () => {
  const review = projectCandidate({
    configuration: fixture.configuration,
    consentFactsDigest: "fixture-route",
    consent: { scope: routeScope, consentFactsDigest: "fixture-route", facts: [], disclosures: { ownership: "external-owned" } },
    disclosure: base.disclosure,
    display: { label: "Fixture", description: "", needs: "" },
    eligible: true, expiresAt: null, facts: [],
    providerId: "fixture", ownership: "external-owned",
  } as unknown as Parameters<typeof projectCandidate>[0]);
  assert.ok(review.consent);
  // Set after projection, as the test below does: the SDK payload shape is covered by the HTTP test.
  review.consent.disclosures = { address: { conditions: timeStatingConditions } };
  const html = renderToStaticMarkup(turnOnCard(review));
  for (const text of timeStatingConditions) {
    assert.ok(html.includes(text), `"${text}" is shown`);
  }
});

test("turn on card rejects a digest alias mismatch without showing unrelated catalog facts", () => {
  const candidate = {
    providerId: base.consent!.scope.providerId,
    display: { label: "Fixture", description: "", needs: "" },
    eligible: true,
    consentFactsDigest: "alias-one",
    expiresAt: null,
    disclosure: base.disclosure,
    facts: [],
    configuration: fixture.configuration,
    consent: { scope: routeScope, consentFactsDigest: "alias-two", facts: [], disclosures: {} },
  };
  const review = projectCandidate(candidate as unknown as Parameters<typeof projectCandidate>[0]);
  const html = renderToStaticMarkup(turnOnCard(review));
  assert.match(html, /couldn.{1,6}t load this service.{1,6}s details/);
  assert.match(html, /disabled=""/);
});

test("turn on card shows the exact address and target covered by approval", () => {
  const expectedOrigin = "https://owner.fixture.invalid";
  const review = projectCandidate({
    configuration: fixture.configuration,
    consentFactsDigest: "fixture-route",
    consent: {
      scope: { ...routeScope, query: { ...routeScope.query, expectedOrigin } },
      consentFactsDigest: "fixture-route",
      facts: [],
      disclosures: { ownership: "external-owned" },
    },
    disclosure: base.disclosure,
    display: { label: "Fixture", description: "", needs: "" },
    eligible: true, expiresAt: null, facts: [],
    providerId: "fixture", ownership: "external-owned",
  } as unknown as Parameters<typeof projectCandidate>[0]);
  // A minimal projected disclosure is enough; the HTTP test covers the SDK payload.
  assert.ok(review.consent);
  review.consent.disclosures = { ownership: "external-owned" };
  const html = renderToStaticMarkup(turnOnCard(review));
  assert.match(html, /Your address will be: https:\/\/owner\.fixture\.invalid/);
  assert.match(html, /Connects to: fixture-target/);
  const empty = renderToStaticMarkup(turnOnCard({ ...review, consent: { ...review.consent, scope: { ...review.consent.scope, query: { ...review.consent.scope?.query, target: "" } } } } as typeof review));
  assert.doesNotMatch(empty, /Connects to/);
});

test("canary private fields are absent from projected setup and route snapshots", () => {
  const canary = "credential-canary-for-projection";
  const action = {
    ...base,
    privateCredential: canary,
    secretHandle: canary,
    consent: { ...base.consent!, facts: [], disclosures: { action: actionDisclosure }, privateCredential: canary },
  };
  const setup = projectAction(action);
  const route = projectCandidate({
    providerId: base.consent!.scope.providerId,
    display: { label: "Fixture", description: "", needs: "" },
    eligible: true,
    consentFactsDigest: "alias-one",
    expiresAt: null,
    disclosure: base.disclosure,
    facts: [],
    configuration: fixture.configuration,
    privateCredential: canary,
    consent: {
      scope: routeScope,
      consentFactsDigest: "alias-one",
      facts: [],
      disclosures: { action: actionDisclosure },
      privateCredential: canary,
    },
  } as unknown as Parameters<typeof projectCandidate>[0]);
  assert.ok(!JSON.stringify({ setup, route }).includes(canary));
});

// The real-shapes fixture has no domain action. These are the projected fields shown in walk 1.
test("a domain setup shows one help line and keeps the full approval in a closed fold", () => {
  const help = "Copy the assigned development domain from your account; it is valid on Free. The reserved ngrok-branded domains are distinct from bring-your-own domains; use either only if your account already permits it.";
  const disclosure = {
    revision: "domain-v1",
    links: [],
    text: "Serve this app through an ngrok HTTPS listener on your assigned development or permitted reserved domain while the app runs. The ngrok edge terminates TLS and can read payloads. Credential custody stays with the configured host backend.",
  };
  const inputAction = {
    id: "provide-domain",
    kind: "provide-value",
    label: "Provide your assigned development or reserved domain",
    help,
    disclosure,
    required: true,
    valueFormat: "domain",
    valueLabel: "Assigned development or reserved domain",
    valuePlaceholder: "example.ngrok.app",
  };
  const providerId = "ngrok-https-edge";
  const facts = [{
    id: "payload-readers",
    group: "privacy",
    known: true,
    value: "The ngrok edge can read the traffic.",
    label: "Payload readers",
    source: "adapter architecture: the ngrok HTTPS edge terminates TLS and forwards HTTP to the host gate (adapters/providers/ngrok-https-edge/index.mjs)",
    reason: null,
    asOf: null,
    affectsConsent: true,
  }];
  const disclosures = { action: inputAction };
  const markup = renderToStaticMarkup(createElement(AllowCard, {
    action: {
      ...inputAction,
      consent: { facts, disclosures, scope: { providerId } },
    } as unknown as Parameters<typeof AllowCard>[0]["action"],
    draft: {
      configuration: {
        inputRequirements: [{ actionId: inputAction.id, label: inputAction.valueLabel, help, required: true, secret: false }],
      },
    } as Parameters<typeof AllowCard>[0]["draft"],
    busy: false, onAllow: () => {}, onOther: () => {}, onRetry: () => {},
  }));
  const dom = new JSDOM(markup);
  try {
    const card = dom.window.document.querySelector("section")!;
    const visible = card.cloneNode(true) as HTMLElement;
    visible.querySelector("details")?.remove();
    const visibleText = visible.textContent ?? "";
    assert.doesNotMatch(visibleText, /Required|Value format|Value placeholder|Date not recorded|adapters\/providers\//);
    assert.equal(visibleText.split(help).length - 1, 1);
    assert.deepEqual(
      [...visible.children].map((node) => node.textContent),
      [inputAction.label, help, inputAction.valueLabel, facts[0]!.value, "AllowChoose another way"],
    );
    const input = visible.querySelector("input")!;
    assert.equal(input.labels?.[0]?.textContent, inputAction.valueLabel);
    assert.equal(input.placeholder, inputAction.valuePlaceholder);

    const fold = card.querySelector("details");
    assert.ok(fold);
    assert.equal(fold.open, false);
    assert.equal(fold.querySelector("summary")?.textContent, "Everything this approval covers");
    assert.equal(card.lastElementChild, fold);
    assert.ok(fold.innerHTML.includes(renderToStaticMarkup(createElement(ConsentFacts, { facts, providerId }))));
    assert.ok(fold.innerHTML.includes(renderToStaticMarkup(createElement(ConsentDisclosures, { value: disclosures, providerId }))));
  } finally {
    dom.window.close();
  }
});
