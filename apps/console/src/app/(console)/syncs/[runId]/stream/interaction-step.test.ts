// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { guidedBrowserInstructions, interactionDoneLabel, interactionInstruction, interactionStepLabel } from "./interaction-step.ts";

test("the step comes from what the run is asking for", () => {
  assert.equal(interactionStepLabel("otp"), "Step 2 of 2: Enter the security code");
  assert.equal(interactionStepLabel("manual_action"), "Step 1 of 2: Sign in");
  assert.equal(interactionStepLabel(undefined), "Step 1 of 2: Sign in");
});

// A browser step that asks for the code typed in the service's own page is `manual_action`, not `otp` (round 9 verify, scene helper-waiting-for-security-code).
test("a browser step whose message asks for a code is step 2", () => {
  assert.equal(interactionStepLabel("manual_action", "Enter the code Venmo sent to your phone, in the browser"), "Step 2 of 2: Enter the security code");
  assert.equal(interactionStepLabel("manual_action", "Sign in to Venmo in the browser"), "Step 1 of 2: Sign in");
});

test("the instruction panel takes its step line from the interaction, not a fixed 'Step 1'", () => {
  const source = readFileSync(new URL("./stream-viewer.tsx", import.meta.url), "utf8");
  assert.match(source, /interactionStepLabel\(interactionKind, message\)/);
  assert.doesNotMatch(source, /<p className="pdpp-caption text-muted-foreground">Step 1 of 2: sign in<\/p>/);
});

test("the done button says what the step asked for", () => {
  assert.equal(interactionDoneLabel("otp"), "Continue");
  assert.equal(interactionDoneLabel("manual_action", "Sign in to Venmo in the browser"), "I’ve signed in");
  assert.equal(interactionDoneLabel("manual_action", "Enter the code Venmo sent to your phone, in the browser"), "I’ve entered the code");
  assert.equal(interactionDoneLabel("manual_action"), "I’ve signed in");
});

test("a plain sign-in step points at the page; any other browser step keeps the connector's words", () => {
  const pointer = "Use the page above.";
  assert.equal(interactionInstruction("manual_action", "Sign in to Venmo in the browser", pointer), pointer);
  assert.equal(interactionInstruction("manual_action", "Please log in to Example.", pointer), pointer);
  assert.equal(interactionInstruction("manual_action", "", pointer), pointer);
  assert.equal(interactionInstruction("manual_action", null, pointer), pointer);
  assert.equal(interactionInstruction("manual_action", "Approve the push notification on your phone.", pointer), "Approve the push notification on your phone.");
  assert.equal(interactionInstruction("manual_action", "Sign in, then pick the account to sync.", pointer), "Sign in, then pick the account to sync.");
  assert.equal(interactionInstruction("manual_action", "Enter the code Venmo sent to your phone, in the browser", pointer), "Enter the code Venmo sent to your phone, in the browser");
  assert.equal(interactionInstruction("otp", "Enter the code we sent", pointer), "Enter the code we sent");
});

test("multiple browser instructions keep the service title even when a sentence mentions a code", () => {
  const message = "Open the app on your phone. Enter the code shown on the page. Return here.";
  assert.deepEqual(guidedBrowserInstructions("manual_action", message), [
    "Open the app on your phone.", "Enter the code shown on the page.", "Return here.",
  ]);
  assert.equal(interactionStepLabel("manual_action", message), false);
  assert.equal(interactionDoneLabel("manual_action", message), "I’ve done this");
  assert.deepEqual(guidedBrowserInstructions("manual_action", "Open the app. Tap Link.\nEnter the code shown here. Return."), [
    "Open the app. Tap Link.", "Enter the code shown here. Return.",
  ]);
  assert.equal(interactionStepLabel("otp", message), "Step 2 of 2: Enter the security code");
  assert.equal(interactionStepLabel("manual_action", "Enter the code shown on the page."), "Step 2 of 2: Enter the security code");
});
