// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { appIdentityDescription } from "@pdpp/display";
import type { PendingApprovalClient } from "../lib/ref-client.ts";
import { pendingClientIdentity } from "./app-access-words.ts";

const client = (over: Partial<PendingApprovalClient> = {}): PendingApprovalClient =>
  ({ display_name: "Notes", registered_at: null, return_host: null, verified_domain: null, ...over });
const CLAIMS_WHO_RUNS_IT = /runs on this computer|runs this app|A program on this computer|access goes/;

test("a verified app’s check and its return address are two facts: 'verified at' is never said of the return host", () => {
  const identity = pendingClientIdentity("Notes", client({ verified_domain: "notes.example", return_host: "elsewhere.example" }));
  assert.equal(identity.title, "Notes · verified at notes.example");
  assert.equal(identity.address, "After you approve, you go back to elsewhere.example.");
  assert.doesNotMatch(`${identity.title} ${identity.address}`, /verified at elsewhere/);
  // When the return host is the verified host, it is one fact and is said once.
  const same = pendingClientIdentity("Notes", client({ verified_domain: "notes.example", return_host: "notes.example" }));
  assert.deepEqual([same.title, same.address], ["Notes · verified at notes.example", ""]);
  // An unknown return host is left out, not guessed.
  const unknown = pendingClientIdentity("Notes", client({ verified_domain: "notes.example" }));
  assert.deepEqual([unknown.title, unknown.address], ["Notes · verified at notes.example", ""]);
});

test("an app set up on this server shows only the return address for this request", () => {
  const prepared = client({ set_up_on_server: true, verified_domain: "identity.example.test" });
  const checking = pendingClientIdentity("Notes", { ...prepared, return_host: "return.example.test" });
  assert.equal(checking.title, "Notes · set up on this server");
  assert.equal(checking.address, "After you approve, you go back to return.example.test.");
  assert.equal(pendingClientIdentity("Notes", { ...prepared, return_host: "this computer" }).address,
    "After you approve, you come back to this computer.");
  assert.equal(pendingClientIdentity("Notes", prepared).address, "");
  assert.equal(pendingClientIdentity("Notes", { ...prepared, return_host: "return.example.test" }, true).address,
    "DataConnect can’t tell where you go after you approve.");
});

test("a return to this computer says where the browser returns, never who runs the app", () => {
  for (const host of ["this computer", "localhost", "127.0.0.1", "[::1]"]) {
    const identity = pendingClientIdentity("Notes", client({ return_host: host }));
    assert.equal(identity.address, "After you approve, you come back to this computer.", host);
    assert.doesNotMatch(identity.address, CLAIMS_WHO_RUNS_IT, host);
  }
});

// Every address on this device reads the same, by the one rule the gates use (isThisDeviceHost). A recorded return
// host comes from a URL parser, which has already dropped its scheme's usual port, so any port it still has is said.
test("a return address is said as a place: this computer for any address on this device, else the host with any port it names", () => {
  for (const host of ["127.0.0.1:17912", "127.0.0.2:3000", "[::1]:8080", "localhost:3000"]) {
    assert.equal(pendingClientIdentity("Notes", client({ return_host: host })).address, "After you approve, you come back to this computer.", host);
  }
  for (const [host, said] of [["tools.example", "tools.example"], ["tools.example:443", "tools.example:443"], ["tools.example:80", "tools.example:80"], ["tools.example:8443", "tools.example:8443"], ["127.evil.example", "127.evil.example"]] as const) {
    assert.equal(pendingClientIdentity("Notes", client({ return_host: host })).address, `After you approve, you go back to ${said}.`, host);
  }
});

test("a return place that cannot be read is said in the design lead’s words, never as given and never as no address", () => {
  for (const host of ["exa mple.com", "[127.0.0.1]", "notes.example:99999"]) {
    assert.equal(pendingClientIdentity("Notes", client({ return_host: host })).address, "DataConnect can’t tell where you go after you approve.", host);
  }
  assert.equal(pendingClientIdentity("Notes", client({ return_host: null })).address, "No address given.", "no place at all stays its own sentence");
});

test("a request whose own details could not be read says what the app says it is and claims no address", () => {
  const identity = pendingClientIdentity("Notes", null, true);
  assert.equal(identity.title, "Says it is Notes.");
  assert.equal(identity.address, "DataConnect can’t tell where you go after you approve.");
  assert.match(identity.warning, /Approve only if you started this yourself/);
  assert.equal(pendingClientIdentity(null, null, true).title, "An app that gave no name.");
  // A request that names no app at all is an app that gave no name; nothing failed to be read.
  const none = pendingClientIdentity(null, null);
  assert.equal(none.title, "An app that gave no name.");
});

test("a saved app’s page says what was checked and whether a registered return is known, never where its data goes", () => {
  const page = (over: Partial<Parameters<typeof appIdentityDescription>[0]> = {}) =>
    appIdentityDescription({ verifiedHost: null, place: null, grouped: false, returnsToVerifiedOrigin: false, ...over });
  assert.equal(page({ verifiedHost: "notes.example" }), "DataConnect checked this app’s details at notes.example.");
  assert.equal(page({ verifiedHost: "notes.example", registeredReturnHost: "return.example.test" }),
    "DataConnect checked this app’s details at notes.example. When you approved it, it went back to return.example.test.");
  assert.equal(page({ place: "notes.example" }), "This app gave its own name. When you approved it, it went back to notes.example. If you don’t recognize it, remove its access.");
  assert.equal(page({ place: "this computer" }), "This app gave its own name. When you approved it, it went back to an address on this computer. If you don’t recognize it, remove its access.");
  assert.equal(page({ place: "notes.example", nameGiven: false }), "This app gave no name. When you approved it, it went back to notes.example. If you don’t recognize it, remove its access.");
  assert.equal(page({ nameGiven: false }), "This app gave no name and no address. If you don’t recognize it, remove its access.");
  assert.equal(page({ place: null }), "This app gave its own name and no address. If you don’t recognize it, remove its access.");
  for (const text of [page({ verifiedHost: "a.example" }), page({ place: "this computer" }), page({ place: "a.example" }), page({})]) {
    assert.doesNotMatch(text, CLAIMS_WHO_RUNS_IT);
  }
});
