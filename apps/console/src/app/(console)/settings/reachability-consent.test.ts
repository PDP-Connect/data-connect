// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { before, mock } from "node:test";
import { JSDOM } from "jsdom";
import type { Action as SetupAction } from "@tnunamak/gozar";
import { projectAction, projectCandidate, projectDraft } from "pdpp-reference-implementation/reachability-projection";
import * as React from "react";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fixture from "../../../../../../reference-implementation/test/fixtures/reachability/configuration.json" with {
  type: "json",
};
import { PlainDisclosure, SetupApprovalCard } from "./reachability-consent.tsx";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { DiagnosticsContext } from "./diagnostics.tsx";
import { SETUP_APPROVAL_DETAILS } from "./way-words.ts";

const openSource = mock.fn(async () => true);
mock.module(new URL("../../../../../../src/lib/open-resource.ts", import.meta.url).href, {
  exports: { openResource: openSource },
});
let AllowCard: typeof import("./turn-on.tsx").AllowCard;
let TurnOnCard: typeof import("./turn-on.tsx").TurnOnCard;
before(async () => {
  ({ AllowCard, TurnOnCard } = await import("./turn-on.tsx"));
});

// The shared Button (vendored, classic JSX runtime) reads the React global while rendering.
Object.assign(globalThis, { React });

test("the approval disclosure uses the supplied language and zone on first render", () => {
  const markup = renderToStaticMarkup(createElement(PersonDateProvider, {
    settings: { language: "de-DE", zone: "America/Chicago" },
    children: createElement(PlainDisclosure, { value: { summary: "Ends 2024-12-07T02:00:00Z" } }),
  }));
  assert.match(markup, /Ends 6\.\u00a0Dez\.\u00a02024, 20:00/);
  assert.doesNotMatch(markup, /Dec\u00a07|2:00\u00a0AM/);
});

const turnOnCard = (candidate: ReturnType<typeof projectCandidate>) =>
  createElement(TurnOnCard, { review: { id: "review-1", kind: "route", candidate }, busy: false, changed: null, onTurnOn: () => {} });

const base = fixture.configuration.actions[0] as SetupAction;
const actionDisclosure = approvedActionFixture(base);
const routeScope = {
  kind: "route" as const,
  registryId: "registry-one",
  operationalScope: "fixture-library-operational-route",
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

type RawDraft = Parameters<typeof projectDraft>[0];
type SetupConsent = NonNullable<SetupAction["consent"]>;

function approvedActionFixture(action: SetupAction): SetupConsent["disclosures"]["action"] {
  // The approval covers the action without its words, its review and its consent.
  const notApproved = ["label", "help", "instructions", "valueLabel", "secretLabel", "valuePlaceholder", "obtainUrl", "person", "review", "consent", "step", "href"] as const;
  const { step, href } = action;
  const authority = Object.fromEntries(Object.entries(action).filter(([key]) => !(notApproved as readonly string[]).includes(key))) as Omit<SetupAction, (typeof notApproved)[number]>;
  const approvedStep = step ? {
    ...step, permission: { id: step.permission.id }, ...(step.options ? { options: step.options.map(({ value }) => ({ value })) } : {}),
  } : undefined;
  return { ...authority, ...(step?.browser || href === undefined ? {} : { href }), ...(approvedStep ? { step: approvedStep } : {}) };
}

function actionWithConsent(
  action: SetupAction,
  facts: SetupConsent["facts"],
  providerId = base.consent!.scope.providerId,
): SetupAction {
  return {
    ...action,
    consent: {
      ...base.consent!,
      facts,
      disclosures: { action: approvedActionFixture(action) },
      scope: {
        ...base.consent!.scope,
        providerId,
        actionId: action.id,
        actionDigest: action.digest,
        disclosureRevision: action.disclosure.revision,
      },
    },
  };
}

function inputDraft(actions: SetupAction[], inputRequirements: RawDraft["configuration"]["inputRequirements"]) {
  const rawDraft = fixture as RawDraft;
  const projected = projectDraft({ ...rawDraft, configuration: { ...rawDraft.configuration, actions, inputRequirements } });
  // The console receives the response over HTTP, where absent optional properties are omitted.
  return JSON.parse(JSON.stringify(projected)) as typeof projected;
}

function allowCard(draft: ReturnType<typeof projectDraft>, index = 0) {
  return createElement(AllowCard, {
    action: draft.configuration.actions[index]!,
    draft,
    busy: false, onAllow: () => {}, onOther: () => {}, onRetry: () => {},
  });
}

function renderAllowCard(draft: ReturnType<typeof projectDraft>, index = 0, technical = false) {
  return new JSDOM(renderToStaticMarkup(createElement(
    DiagnosticsContext.Provider, { value: { technical } }, allowCard(draft, index),
  )));
}

// The real-shapes fixture has no domain action. These are the fields shown in walk 1.
test("a domain setup shows one help line and keeps the full approval in a closed fold", () => {
  const help = "Copy the assigned development domain from your account; it is valid on Free. The reserved ngrok-branded domains are distinct from bring-your-own domains; use either only if your account already permits it.";
  const disclosure = {
    revision: "domain-v1",
    links: [],
    text: "Serve this app through an ngrok HTTPS listener on your assigned development or permitted reserved domain while the app runs. The ngrok edge terminates TLS and can read payloads. Credential custody stays with the configured host backend.",
  };
  const inputAction = {
    id: "provide-domain",
    kind: "provide-value" as const,
    digest: "domain-digest",
    label: "Provide your assigned development or reserved domain",
    help,
    disclosure,
    required: true,
    valueFormat: "domain" as const,
    valueLabel: "Assigned development or reserved domain",
    valuePlaceholder: "example.ngrok.app",
  };
  const reader = "The ngrok edge can read the traffic.";
  const source = "adapter architecture: the ngrok HTTPS edge terminates TLS and forwards HTTP to the host gate (adapters/providers/ngrok-https-edge/index.mjs)";
  const action = actionWithConsent(inputAction, [{
    id: "payload-readers",
    group: "privacy",
    known: true,
    value: reader,
    label: "Payload readers",
    source,
    asOf: null,
    affectsConsent: true,
  }], "ngrok-https-edge");
  const draft = inputDraft([action], [{
    id: "domain", actionId: action.id, kind: "domain", label: inputAction.valueLabel,
    help, required: true, secret: false, obtainUrl: null, validation: "syntax-only",
  }]);
  const dom = renderAllowCard(draft);
  try {
    const card = dom.window.document.querySelector("section")!;
    const visible = card.cloneNode(true) as HTMLElement;
    visible.querySelector("details")?.remove();
    const visibleText = visible.textContent ?? "";
    assert.doesNotMatch(visibleText, /Required|Value format|Value placeholder|Date not recorded|adapters\/providers\//);
    assert.equal(visibleText.split(help).length - 1, 1);
    assert.deepEqual(
      [...visible.children].map((node) => node.textContent),
      [inputAction.label, help, inputAction.valueLabel, `Who can read the traffic ${reader}`, "AllowChoose another way"],
    );
    const input = visible.querySelector("input")!;
    assert.equal(input.labels?.[0]?.textContent, inputAction.valueLabel);
    assert.equal(input.placeholder, inputAction.valuePlaceholder);

    const fold = card.querySelector("details");
    assert.ok(fold);
    assert.equal(fold.open, false);
    assert.equal(fold.querySelector("summary")?.textContent, SETUP_APPROVAL_DETAILS);
    assert.equal(card.lastElementChild, fold);
    // GoZar 0.5.12 approves the precise action and disclosure, not its help, label or placeholder.
    assert.deepEqual(
      [...fold.querySelectorAll("[data-disclosure] dt + dd > [data-consent-value]")].map((node) => [
        node.parentElement?.previousElementSibling?.textContent,
        node.textContent,
      ]),
      [
        ["Text", disclosure.text],
        ["Required", "true"],
        ["Value format", inputAction.valueFormat],
      ],
    );
    assert.deepEqual(
      [...fold.querySelectorAll('section[aria-label="privacy"] h4, section[aria-label="privacy"] dt, section[aria-label="privacy"] dd')].map((node) => node.textContent),
      ["privacy", "Payload readers", reader, `${source} · Date not recorded`],
    );
  } finally {
    dom.window.close();
  }
});

test("a step the library words for a person shows those words, and keeps its own text in the closed fold", () => {
  const libraryHelp = "Use an agent authtoken, not an API key. Saving it checks local syntax only; presence does not establish provider acceptance.";
  const person = {
    title: "Paste your ngrok authtoken",
    obtainHelp: "Sign in at https://dashboard.ngrok.com/get-started/your-authtoken and copy the token under \"Your Authtoken\".",
    fieldLabel: "Your ngrok authtoken",
  };
  const step = {
    id: "auth", kind: "provide-secret" as const, digest: "auth-digest", label: "Provide your ngrok agent authtoken",
    help: libraryHelp, secretLabel: "ngrok agent authtoken", required: true,
    disclosure: { revision: "auth-v1", text: "The relay can see the traffic.", links: [] },
  };
  // The library puts the same words on the step and on its input; the server passes both on.
  const action = { ...actionWithConsent(step, []), person: { ...person, fieldLabel: null } };
  const requirement = { id: "token", actionId: step.id, kind: "text", label: "Token", help: libraryHelp, required: true, secret: true, obtainUrl: null, validation: "syntax-only", person };
  const draft = inputDraft([action], [requirement] as unknown as RawDraft["configuration"]["inputRequirements"]);
  assert.deepEqual(draft.configuration.actions[0]!.person, { ...person, fieldLabel: null }, "the real projection keeps the step's words");
  const dom = renderAllowCard(draft);
  try {
    const card = dom.window.document.querySelector("section")!;
    const visible = card.cloneNode(true) as HTMLElement;
    visible.querySelector("details")?.remove();
    assert.deepEqual(
      [...visible.children].slice(0, 3).map((node) => node.textContent),
      [person.title, person.obtainHelp, person.fieldLabel],
    );
    assert.equal(visible.querySelector("input")?.labels?.[0]?.textContent, person.fieldLabel);
    for (const engineer of [libraryHelp, step.label, step.secretLabel]) {
      assert.ok(!(visible.textContent ?? "").includes(engineer), `not on the page: ${engineer}`);
      assert.ok((card.querySelector("details")?.textContent ?? "").includes(engineer), `in the closed fold: ${engineer}`);
    }
    assert.equal(card.querySelector("details")?.open, false);
  } finally {
    dom.window.close();
  }
});

test("the library's where-to-get-it line is the link to the step's https address, and a non-https address gives only the line", () => {
  const person = { title: "Paste your ngrok authtoken", obtainHelp: "Sign in at ngrok and copy the token under \"Your Authtoken\".", fieldLabel: "Your ngrok authtoken" };
  const step = {
    id: "auth", kind: "provide-secret" as const, digest: "auth-digest", label: "Provide your ngrok agent authtoken",
    secretLabel: "ngrok agent authtoken", required: true,
    disclosure: { revision: "auth-v1", text: "The relay can see the traffic.", links: [] },
  };
  const render = (obtainUrl: string) => {
    const requirement = { id: "token", actionId: step.id, kind: "text", label: "Token", required: true, secret: true, obtainUrl, validation: "syntax-only", person };
    const action = { ...actionWithConsent(step, []), person };
    const draft = inputDraft([action], [requirement] as unknown as RawDraft["configuration"]["inputRequirements"]);
    return renderAllowCard(draft);
  };
  const https = render("https://dashboard.ngrok.com/get-started/your-authtoken");
  try {
    const link = https.window.document.querySelector("section a");
    assert.equal(link?.textContent, person.obtainHelp);
    assert.equal(link?.getAttribute("href"), "https://dashboard.ngrok.com/get-started/your-authtoken");
  } finally {
    https.window.close();
  }
  const plainAddress = render("http://dashboard.ngrok.com/token");
  try {
    assert.equal(plainAddress.window.document.querySelector("section a"), null, "no link for a non-https address");
    assert.match(plainAddress.window.document.querySelector("section")?.textContent ?? "", /copy the token under "Your Authtoken"\./);
    assert.doesNotMatch(plainAddress.window.document.querySelector("section")?.textContent ?? "", /http:\/\/dashboard/, "an unsafe address is not shown");
  } finally {
    plainAddress.window.close();
  }
});

test("a way with several inputs shows only the current field and keeps its approval available", () => {
  const token = actionWithConsent({
    id: "account-token", kind: "provide-secret", digest: "token-digest", label: "Provide your account token",
    help: "Copy the token from your account.", secretLabel: "Account token", required: true,
    disclosure: { revision: "one", text: "The relay can see the traffic.", links: [] },
  }, []);
  const name = actionWithConsent({
    id: "account-name", kind: "provide-value", digest: "name-digest", label: "Provide your account name",
    help: "Use the name from your account.", valueLabel: "Account name", required: true, valueFormat: "text",
    disclosure: { revision: "two", text: "The relay can see the traffic.", links: [] },
  }, []);
  const draft = inputDraft([token, name], [
    { id: "token", actionId: token.id, kind: "text", label: "Token", help: token.help!, required: true, secret: true, obtainUrl: null, validation: "syntax-only" },
    { id: "name", actionId: name.id, kind: "text", label: "Name", help: name.help!, required: true, secret: false, obtainUrl: null, validation: "syntax-only" },
  ]);
  for (const [index, action, label, type, otherHelp] of [
    [0, token, token.secretLabel, "password", name.help],
    [1, name, name.valueLabel, "text", token.help],
  ] as const) {
    const dom = renderAllowCard(draft, index);
    try {
      const { document } = dom.window;
      const inputs = document.querySelectorAll("input");
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0]?.type, type);
      assert.equal(inputs[0]?.labels?.[0]?.textContent, label);
      assert.ok(!document.body.textContent?.includes(otherHelp!));
      const fold = document.querySelector("details");
      assert.ok(fold);
      assert.equal(fold.open, false);
      assert.equal(fold.querySelector("summary")?.textContent, SETUP_APPROVAL_DETAILS);
      assert.deepEqual(
        [...fold.querySelectorAll("[data-disclosure] dt + dd > [data-consent-value]")].map((node) => [
          node.parentElement?.previousElementSibling?.textContent,
          node.textContent,
        ]),
        [
          ["Text", action.disclosure.text],
          ["Required", String(action.required)],
          ...(action.valueFormat ? [["Value format", action.valueFormat]] : []),
        ],
      );
      assert.ok(!fold.textContent?.includes(label!));
      const visible = document.body.cloneNode(true) as HTMLElement;
      visible.querySelector("details")?.remove();
      const visibleText = visible.textContent ?? "";
      assert.equal(visibleText.split(action.help!).length - 1, 1);
      assert.match(visibleText, /The relay can see the traffic\./);
      assert.doesNotMatch(visible.textContent ?? "", /This way does not say/);
    } finally {
      dom.window.close();
    }
  }
});

test("an input whose approval could not be read offers a retry and cannot be allowed", () => {
  const action = {
    id: "name", kind: "provide-value" as const, digest: "name-digest", label: "Provide your account name",
    disclosure: { revision: "one", text: "The relay can see the traffic.", links: [] },
    effects: { writes: ["/example/config"], networkOrigins: [], requiresPrivilege: false, restartRequired: false },
  };
  const dom = renderAllowCard(inputDraft([action], [{
    id: "name", actionId: action.id, kind: "text", label: "Name", help: "", required: false, secret: false, obtainUrl: null, validation: "syntax-only",
  }]));
  try {
    const { document } = dom.window;
    assert.match(document.querySelector('[role="status"]')?.textContent ?? "", /couldn't load this service's details/);
    const buttons = [...document.querySelectorAll("button")];
    assert.equal(buttons.find((button) => button.textContent === "Allow")?.disabled, true);
    assert.equal(buttons.find((button) => button.textContent === "Try again")?.disabled, false);
    const fold = document.querySelector("details");
    const visible = document.body.cloneNode(true) as HTMLElement;
    visible.querySelector("details")?.remove();
    assert.match(visible.textContent ?? "", /The relay can see the traffic\./);
    assert.doesNotMatch(visible.textContent ?? "", /\/example\/config/);
    assert.equal(fold?.open, false);
    assert.equal(fold?.querySelector("summary")?.textContent, "What is known so far about this approval");
    assert.match(fold?.textContent ?? "", /Changes \/example\/config\./);
  } finally {
    dom.window.close();
  }
});

const helpAction = {
  id: "account-name", kind: "provide-value" as const, digest: "name-digest", label: "Provide your account name",
  help: "Use your account settings.",
  disclosure: { revision: "one", text: "This connection keeps your current address.", links: [] },
};
const nameRequirement = {
  id: "name", actionId: helpAction.id, kind: "text" as const, label: "Name",
  help: "Paste the name shown under Profile.", required: true, secret: false, obtainUrl: null, validation: "syntax-only" as const,
};

test("a setup shows both directions once when the field's help differs from the action's help", () => {
  const dom = renderAllowCard(inputDraft([actionWithConsent(helpAction, [])], [nameRequirement]));
  try {
    const visible = dom.window.document.body.cloneNode(true) as HTMLElement;
    visible.querySelector("details")?.remove();
    const text = visible.textContent ?? "";
    assert.equal(text.split(nameRequirement.help).length - 1, 1);
    assert.equal(text.split(helpAction.help).length - 1, 1);
    assert.equal(visible.querySelector("input")?.parentElement?.querySelector(".pdpp-field__hint")?.textContent, nameRequirement.help);
    assert.doesNotMatch(text, /This way does not say/);
    assert.match(text, /This connection keeps your current address\./);
  } finally {
    dom.window.close();
  }
});

test("an HTTPS source for an input is linked, using the field's source before the action's", () => {
  const url = "https://example.test/profile";
  for (const [actionUrl, fieldUrl] of [
    [url, null],
    ["https://other.example.test/account", url],
  ] as const) {
    const action = actionWithConsent({ ...helpAction, obtainUrl: actionUrl }, []);
    const dom = renderAllowCard(inputDraft([action], [{ ...nameRequirement, obtainUrl: fieldUrl }]));
    try {
      const link = dom.window.document.querySelector("a");
      assert.equal(link?.textContent, "Where to get it");
      assert.equal(link?.getAttribute("href"), url);
    } finally {
      dom.window.close();
    }
  }
});

test("rejected input sources leave only the source label, including in the technical view", () => {
  const marker = "fixture-source-private";
  for (const address of [
    `https://user:${marker}@example.test/profile`,
    `https://${marker}@example.test/profile`,
    `http://example.test/${marker}`,
    `data:text/plain,${marker}`,
    `javascript:void("${marker}")`,
    `/profile/${marker}`,
    `https://exa mple.test/${marker}`,
  ]) {
    for (const action of [actionWithConsent({ ...helpAction, obtainUrl: address }, []), { ...helpAction, obtainUrl: address }]) {
      const draft = inputDraft([action], [{ ...nameRequirement, obtainUrl: address }]);
      assert.doesNotMatch(JSON.stringify(draft), new RegExp(marker));
      const dom = renderAllowCard(draft, 0, true);
      try {
        const { document } = dom.window;
        assert.equal(document.querySelector("a"), null);
        assert.ok([...document.querySelectorAll("p")].some((line) => line.textContent === "Where to get it"));
        assert.doesNotMatch(dom.serialize(), new RegExp(marker));
        const diagnostics = document.querySelector("[data-diagnostics] pre");
        assert.ok(diagnostics);
        assert.doesNotMatch(diagnostics.textContent ?? "", new RegExp(marker));
      } finally {
        dom.window.close();
      }
    }
  }
});

test("a console given an unfiltered source keeps it out of the link and technical view", () => {
  const draft = inputDraft([helpAction], [nameRequirement]);
  draft.configuration.actions[0]!.obtainUrl = "https://user:fixture-source-private@example.test/profile";
  const dom = renderAllowCard(draft, 0, true);
  try {
    assert.equal(dom.window.document.querySelector("a"), null);
    assert.match(dom.window.document.body.textContent ?? "", /Where to get it/);
    assert.doesNotMatch(dom.serialize(), /fixture-source-private/);
  } finally {
    dom.window.close();
  }
});

test("an absent source leaves no line and the privacy fallback requires an absent declaration", () => {
  const action = actionWithConsent({ ...helpAction, disclosure: { ...helpAction.disclosure, text: "" } }, []);
  const dom = renderAllowCard(inputDraft([action], [nameRequirement]));
  try {
    const { document } = dom.window;
    assert.doesNotMatch(document.body.textContent ?? "", /Where to get it/);
    assert.match(document.body.textContent ?? "", /This way does not say who can read what passes through\./);
  } finally {
    dom.window.close();
  }
});

test("all declared prose remains visible when there is no reader fact", () => {
  const action = actionWithConsent({ ...helpAction }, []);
  action.consent!.disclosures.action.disclosure = {
    ...helpAction.disclosure, text: "The relay can see the traffic.",
  };
  const dom = renderAllowCard(inputDraft([action], [nameRequirement]));
  try {
    const visible = dom.window.document.body.cloneNode(true) as HTMLElement;
    visible.querySelector("details")?.remove();
    assert.match(visible.textContent ?? "", /This connection keeps your current address\./);
    assert.match(visible.textContent ?? "", /The relay can see the traffic\./);
    assert.doesNotMatch(visible.textContent ?? "", /This way does not say/);
    const fold = dom.window.document.querySelector("details")!;
    assert.equal(fold.open, false);
    fold.querySelector("summary")!.click();
    assert.equal(fold.open, true);
    assert.match(fold.textContent ?? "", /This connection keeps your current address\./);
    assert.match(fold.textContent ?? "", /The relay can see the traffic\./);
  } finally {
    dom.window.close();
  }
});

test("setup shows library words separately from the precise operational action it will approve", () => {
  const shaped = actionWithConsent({
    ...helpAction,
    person: { title: "Library setup title", obtainHelp: null, fieldLabel: null },
    command: ["preview-fixture", "read-only"],
    requires: ["fixture-program"],
    connect: { host: "relay.example.test", port: 4242, transport: "fixture-open-transport", hostKeyTrust: "fixture-trust", identity: "fixture-identity" },
    uses: { requests: [{ method: "GET", url: "https://example.test/fixture-review" }] },
  }, []);
  const projected = projectAction(shaped);
  assert.equal(projected.consent?.scope.operationalScope, base.consent!.scope.operationalScope);
  const view = JSON.stringify(projected.consent?.disclosures);
  assert.doesNotMatch(view, /Library setup title|valueLabel|obtainUrl|instructions|valuePlaceholder/);
  assert.match(view, /fixture-open-transport/);
  const html = renderToStaticMarkup(createElement(SetupApprovalCard, { action: projected, onApprove: () => {} }));
  for (const expected of ["Library setup title", "preview-fixture", "fixture-program", "relay.example.test", "4242",
    "fixture-open-transport", "https://example.test/fixture-review"]) assert.ok(html.includes(expected), expected);
});

test("a reader fact still has a labelled line when it repeats the help", () => {
  const reader = "The relay can see the traffic.";
  const action = actionWithConsent({
    ...helpAction, help: reader, disclosure: { ...helpAction.disclosure, text: reader },
  }, [{
    id: "payload-readers", group: "privacy", known: true, value: reader, label: "Payload readers",
    source: "fixture", asOf: null, affectsConsent: true,
  }]);
  action.disclosure = helpAction.disclosure;
  const dom = renderAllowCard(inputDraft([action], [{ ...nameRequirement, help: reader }]));
  try {
    const visible = dom.window.document.body.cloneNode(true) as HTMLElement;
    visible.querySelector("details")?.remove();
    assert.match(visible.textContent ?? "", /Who can read the traffic The relay can see the traffic\./);
    assert.doesNotMatch(visible.textContent ?? "", /This connection keeps your current address/);
    assert.match(dom.window.document.querySelector("details")?.textContent ?? "", /This connection keeps your current address\./);
  } finally {
    dom.window.close();
  }
});

test("clicking the validated source calls the shared opener", async () => {
  const address = "https://example.test/caf%C3%A9?q=a%20b";
  const draft = inputDraft([actionWithConsent({ ...helpAction, obtainUrl: address }, [])], [nameRequirement]);
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test" });
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const save = { window: globals.window, document: globals.document, IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globals, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.querySelector("#root")!);
  try {
    await act(async () => root.render(allowCard(draft)));
    openSource.mock.resetCalls();
    dom.window.document.querySelector("a")!.click();
    assert.deepEqual(openSource.mock.calls.map(({ arguments: args }) => args), [[address, { kind: "external-url" }]]);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globals, save);
    dom.window.close();
  }
});
