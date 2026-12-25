// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { APPROVAL_FOOT_ORDER, APPROVAL_SECTION_ORDER, approvalFoot, approvalBreadth, approvalHeadline, approvalHeadlineName, approvalIdentity, approvalNameVouched, approvalSections, approvalSelectionLimits, approvalSentenceName, approvalSummaryLine, saysItIs, unknownAppName, unverifiedAppWarning, approvalChosenCount, approvalPickerAfter, approvalPickerHeadline, approvalPickerIdentity, approvalPickerWarning, approvalRowTypeCount, returnAddressUnreadable } from "./approval-words.ts";

test("approval section order is identity, duration, after, read, independent of insertion order", () => {
  assert.deepEqual(APPROVAL_SECTION_ORDER, ["identity", "duration", "after", "read"]);
  assert.deepEqual(approvalSections({ read: 4, after: 3, duration: 2, identity: 1 }), [1, 2, 3, 4]);
});

test("approval counts group thousands and keep the singular record wording", () => {
  assert.equal(approvalSummaryLine(1234, "For 90 days."), "1,234 data sources · for 90 days");
  assert.match(approvalBreadth(1234), /^All 1,234 types of data/u);
  assert.equal(approvalSelectionLimits({ resources: ["one"] }), "Only 1 specific record.");
  assert.equal(approvalSelectionLimits({ resources: Array(1234).fill("record") }), "Only 1,234 specific records.");
});

test("the headline names the app only when the app gave a name, and the sources it asks for", () => {
  assert.equal(approvalHeadline("Concert Finder", ["Steam"]), "Concert Finder wants to read Steam");
  assert.equal(approvalHeadline("  Concert Finder ", ["Steam", "Gmail"]), "Concert Finder wants to read data from 2 data sources");
  assert.equal(approvalHeadline("Concert Finder", []), "Concert Finder wants to read your data");
  for (const none of [null, undefined, "", "   ", unknownAppName]) {
    assert.equal(approvalHeadline(none, ["Steam"]), "An app wants to read Steam");
  }
  assert.equal(approvalHeadline("x".repeat(80), []), `${"x".repeat(59)}… wants to read your data`);
});

test("a request that was not checked says only what the app says it is, and that it cannot tell where you go", () => {
  const unchecked = approvalIdentity({ name: "Concert Finder", checked: false, returnHost: "evil.example", verifiedHost: "evil.example" });
  assert.equal(unchecked.title, "Says it is Concert Finder.");
  assert.equal(unchecked.address, "DataConnect can’t tell where you go after you approve.");
  assert.equal(unchecked.warning, unverifiedAppWarning);
  assert.ok(!unchecked.summary.includes("evil.example"));
  assert.equal(approvalIdentity({ name: null, checked: false }).title, "An app that gave no name.");
  assert.equal(saysItIs(null), "An app that gave no name.");
  // Core §6: with no display name, the ID the app signs in with is its identity.
  assert.equal(approvalIdentity({ name: " ", clientId: "cli_1" }).title, "An app that gave no name, with the ID cli_1.");
  assert.equal(approvalIdentity({ name: null, clientId: "https://a.example/id", verifiedHost: "a.example" }).title, "An app that gave no name, with the ID https://a.example/id · verified at a.example");
  assert.equal(approvalIdentity({ name: "Concert Finder", clientId: "cli_1" }).title, "Says it is Concert Finder.");
});

// Risk: a name an app gave about itself became the headline DataConnect states, with a smaller identity section under it
// saying the name was not verified. Oracle: the one rule both pages call, over every combination of what DataConnect knows.
test("an app is named in the headline only when DataConnect vouches for it, from the same facts the identity section reads", () => {
  const name = "Concert Finder";
  assert.equal(approvalHeadlineName({ name }), null, "nothing verified");
  assert.equal(approvalHeadlineName({ name, verifiedHost: null, setUpOnServer: false }), null);
  assert.equal(approvalHeadlineName({ name, verifiedHost: "concert.example" }), name, "its address was verified");
  assert.equal(approvalHeadlineName({ name, setUpOnServer: true }), name, "set up on this server");
  assert.equal(approvalHeadlineName({ name, verifiedHost: "concert.example", checked: false }), null, "the request could not be checked");
  assert.equal(approvalHeadlineName({ name: null, verifiedHost: "concert.example" }), null, "no name was given");
  for (const facts of [{}, { verifiedHost: "concert.example" }, { setUpOnServer: true }, { checked: false, verifiedHost: "concert.example" }]) {
    const vouched = approvalNameVouched(facts);
    const identity = approvalIdentity({ name, ...facts });
    // The identity section asserts the name exactly when the headline does; otherwise it says "Says it is".
    assert.equal(vouched, !identity.title.startsWith("Says it is"), JSON.stringify(facts));
    assert.equal(approvalHeadline(approvalHeadlineName({ name, ...facts }), ["Steam"]), vouched ? `${name} wants to read Steam` : "An app wants to read Steam");
  }
});

// Risk: the headline left a claimed name out, but the sentences about keeping data and what the app may do repeated it.
test("a sentence names an app only when the headline would, and otherwise says this app", () => {
  assert.equal(approvalSentenceName(approvalHeadlineName({ name: "Concert Finder", verifiedHost: "concert.example" })), "Concert Finder");
  assert.equal(approvalSentenceName(approvalHeadlineName({ name: "Concert Finder" })), "This app");
  assert.equal(approvalSentenceName(approvalHeadlineName({ name: "Concert Finder" }), "middle"), "this app");
  assert.equal(approvalSentenceName(unknownAppName), "This app");
});

test("the foot is technical details, summary line, tick, reason, actions; the bar starts at the summary line", () => {
  assert.deepEqual(APPROVAL_FOOT_ORDER, ["technical", "summary", "confirmation", "reason", "actions"]);
  assert.deepEqual(
    approvalFoot({ actions: "e", confirmation: "c", reason: "d", summary: "b", technical: "a" }),
    { bar: ["b", "c", "d", "e"], page: ["a"] },
  );
});

test("the headline names a data source only when there is one; two of the same service are counted", () => {
  assert.equal(approvalHeadline(null, ["Steam"]), "An app wants to read Steam");
  assert.equal(approvalHeadline(null, ["Steam", "Steam"]), "An app wants to read data from 2 data sources");
  assert.equal(approvalHeadline("Scene Assistant", ["Steam", "Amazon", "YNAB"]), "Scene Assistant wants to read data from 3 data sources");
});

test("the picker's headline states a name as fact only when DataConnect vouches for it", () => {
  const text = (input: Parameters<typeof approvalPickerHeadline>[0]) => {
    const { before, name, after } = approvalPickerHeadline(input);
    return `${before}${name}${after}`;
  };
  assert.equal(text({ name: "Google" }), "An app that calls itself Google wants to read your data");
  assert.equal(text({ name: "Google", verifiedHost: "google.com" }), "Google wants to read your data");
  assert.equal(text({ name: "Notes", setUpOnServer: true }), "Notes wants to read your data");
  for (const none of [null, "", "  ", unknownAppName]) {
    assert.equal(text({ name: none }), "An app that gave no name wants to read your data");
  }
  assert.equal(approvalPickerHeadline({ name: "x".repeat(80) }).name, `${"x".repeat(59)}…`);
});

test("under the headline: the warning or the checked address, then where the person goes", () => {
  assert.deepEqual(approvalPickerIdentity({ name: "Google", returnHost: "redirect.example" }), {
    checkedBy: "", warning: approvalPickerWarning.named, goesBack: "You go back to redirect.example.", id: "",
  });
  assert.deepEqual(approvalPickerIdentity({ clientId: "client-7", returnHost: "this computer" }), {
    checkedBy: "", warning: approvalPickerWarning.unnamed, goesBack: "You come back to this computer.", id: "Its ID is client-7.",
  });
  assert.deepEqual(approvalPickerIdentity({ name: "Google", verifiedHost: "google.com", returnHost: "google.com" }), {
    checkedBy: "Verified at google.com.", warning: "", goesBack: "", id: "",
  });
  assert.equal(approvalPickerIdentity({ name: "Google", verifiedHost: "google.com", returnHost: "other.example" }).goesBack, "You go back to other.example.");
  assert.equal(approvalPickerIdentity({ name: "Notes", setUpOnServer: true }).checkedBy, "Set up on this server.");
  assert.equal(approvalPickerIdentity({ name: "A", returnHost: "::not a host::" }).goesBack, returnAddressUnreadable);
  assert.equal(approvalPickerIdentity({ name: "A" }).goesBack, "No address given.");
});

test("the picker's warning advises with the word on its button, and the shared sentence keeps its own", () => {
  assert.equal(approvalPickerWarning.named, "DataConnect can’t confirm that name. Allow this only if you started it yourself a moment ago.");
  assert.equal(approvalPickerWarning.unnamed, "DataConnect can’t confirm who is asking. Allow this only if you started it yourself a moment ago.");
  assert.equal(unverifiedAppWarning, "Approve only if you started this yourself a moment ago.");
});

test("a row counts its types, and says how many of them when some are left out", () => {
  assert.deepEqual(approvalRowTypeCount(0, 5), { count: "5", noun: "types" });
  assert.deepEqual(approvalRowTypeCount(5, 5), { count: "5", noun: "types" });
  assert.deepEqual(approvalRowTypeCount(4, 5), { count: "4 of 5", noun: "types" });
  assert.deepEqual(approvalRowTypeCount(0, 1), { count: "1", noun: "type" });
  assert.equal(approvalChosenCount(7, 1034), "7 of 1,034 chosen");
});

test("a stated time limit changes what the picker says about keeping data", () => {
  const none = approvalPickerAfter(null);
  const stated = approvalPickerAfter("P30D");
  assert.match(none.lines[0]!, /It gave no time limit\.$/u);
  assert.match(stated.lines[0]!, /at most 30 days\.$/u);
  assert.match(none.parts[2]!.text, /with no end/u);
  assert.match(stated.parts[2]!.text, /no longer than the 30 days it stated/u);
  assert.deepEqual(stated.lines.slice(1), none.lines.slice(1));
  assert.deepEqual(stated.parts.slice(0, 2), none.parts.slice(0, 2));
});
