// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The automatic-update classifier over real connector manifests.
 *
 * `fixtures/auto-update-manifest-pairs/` holds released manifests copied from the data-connectors history (its
 * README lists the commit of each file). A test that needs a "before" the history does not have derives it by one
 * minimal edit of a real manifest, and its name says so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The publisher's own build of a source's declaration, as each released artifact carries it.
// @ts-expect-error The tools package ships this module without types.
import { buildSourceDeclaration, serializeSourceDeclaration } from "../node_modules/@opendatalabs/data-connectors-tools/packages/connector-installer-core/source-declaration.mjs";
import { catalogManifest } from "../server/connector-install/index.ts";
import { classifyUpdate, updateHoldReasons } from "../server/connector-install/update-classifier.ts";

interface ManifestStream extends Record<string, unknown> {
  description: string;
  display: { detail: string; label: string };
  name: string;
  primary_key: string[];
  schema: { properties: Record<string, unknown> };
}

interface Manifest extends Record<string, unknown> {
  brand: { background_color: string };
  capabilities?: Record<string, unknown>;
  reason_display_messages: Record<string, string>;
  runtime_requirements: { bindings: Record<string, { required: boolean }> };
  setup: {
    credential_capture: {
      description: string;
      fields: { label?: string; name: string; required: boolean; secret: boolean; type: string }[];
      label: string;
    };
  };
  source: { id: string };
  streams: ManifestStream[];
  version: string;
}

const AUTO = { action: "auto" };
const UNKNOWN = { action: "hold", kinds: [], reason: "unknown" };
const heldFor = (reason: string) => ({ ...UNKNOWN, reason });

function streamAt(manifest: Manifest, index: number): ManifestStream {
  const stream = manifest.streams[index];
  assert.ok(stream, `released fixture needs stream ${index}`);
  return stream;
}

function released(file: string): Manifest {
  return JSON.parse(readFileSync(new URL(`./fixtures/auto-update-manifest-pairs/${file}.json`, import.meta.url), "utf8"));
}

function edited(file: string, edit: (manifest: Manifest) => void): Manifest {
  const manifest = released(file);
  edit(manifest);
  return manifest;
}

test("real pair: amazon 0.2.17 to 0.2.18 changes no sign-in, permission or stream, so it installs on its own", () => {
  assert.deepEqual(classifyUpdate(released("amazon-0.2.17"), released("amazon-0.2.18")), { action: "auto" });
});

test("a declaration-only edit of real amazon 0.2.18 (stream label and detail, reason text, brand, version) installs on its own", () => {
  const after = edited("amazon-0.2.18", (m) => {
    m.version = "0.2.19";
    streamAt(m, 0).display.label = "Your Amazon purchases";
    streamAt(m, 0).display.detail = "Edited detail text.";
    streamAt(m, 0).description = "Edited description.";
    m.brand.background_color = "#000000";
    m.reason_display_messages.item_count_shortfall = "Edited reason text.";
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), { action: "auto" });
});

test("a change of what a connector says about itself (listing, refresh advice, moved start date) installs", () => {
  for (const capability of [
    { public_listing: { tier: "preview" } },
    { refresh_policy: { recommended_mode: "manual" } },
    { handles_moved_start_date: true },
    { human_interaction: ["otp"] },
  ]) {
    const after = edited("amazon-0.2.18", (m) => {
      m.capabilities = { ...m.capabilities, ...capability };
    });
    assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), AUTO, JSON.stringify(capability));
  }
});


test("a field added to a stream of real amazon 0.2.18 keeps every grant's access, so it installs on its own", () => {
  const after = edited("amazon-0.2.18", (m) => {
    streamAt(m, 0).schema.properties.gift_note = { type: ["string", "null"] };
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), { action: "auto" });
});

test("a reworded sign-in form (labels and descriptions only) of real amazon 0.2.18 is not a sign-in change", () => {
  const after = edited("amazon-0.2.18", (m) => {
    m.setup.credential_capture.label = "Amazon login";
    m.setup.credential_capture.description = "New description.";
    const [field] = m.setup.credential_capture.fields;
    assert.ok(field);
    field.label = "Email or mobile";
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), { action: "auto" });
});

test("real pair: spotify 0.1.2 to 0.1.1 changes how you sign in, so it is held for sign-in", () => {
  assert.deepEqual(classifyUpdate(released("spotify-0.1.2"), released("spotify-0.1.1")), {
    action: "hold",
    kinds: [],
    reason: "sign_in",
  });
});

test("a sign-in field added to real amazon 0.2.18 (minimal edit) is held for sign-in", () => {
  const after = edited("amazon-0.2.18", (m) => {
    m.setup.credential_capture.fields.push({ name: "otp", type: "text", required: true, secret: true });
  });
  assert.equal(classifyUpdate(released("amazon-0.2.18"), after).action, "hold");
  assert.equal((classifyUpdate(released("amazon-0.2.18"), after) as { reason: string }).reason, "sign_in");
});

test("real pair: spotify 0.1.33 to 0.1.31 changes the requested permissions, so it is held for permissions", () => {
  assert.deepEqual(classifyUpdate(released("spotify-0.1.33"), released("spotify-0.1.31")), {
    action: "hold",
    kinds: [],
    reason: "permissions",
  });
});

test("a new browser permission on real amazon 0.2.18 (minimal edit) is held for permissions", () => {
  const after = edited("amazon-0.2.18", (m) => {
    m.runtime_requirements.bindings.filesystem = { required: true };
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), { action: "hold", kinds: [], reason: "permissions" });
});

test("real pair: chatgpt 0.2.35 to 0.2.37 adds a new kind of data, so it installs on its own", () => {
  assert.deepEqual(classifyUpdate(released("chatgpt-0.2.35"), released("chatgpt-0.2.37")), AUTO);
});

test("real pair: chatgpt 0.2.37 to 0.2.35 removes a stream, so it is held and names the removed kind", () => {
  assert.deepEqual(classifyUpdate(released("chatgpt-0.2.37"), released("chatgpt-0.2.35")), {
    action: "hold",
    kinds: ["Your ChatGPT plan"],
    reason: "removed_streams",
  });
});

test("a stream renamed in real amazon 0.2.18 (minimal edit) is a removal: held as 'stops copying' with the old kind", () => {
  const after = edited("amazon-0.2.18", (m) => {
    streamAt(m, 2).name = "account_profile";
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), {
    action: "hold",
    kinds: ["Your Amazon account"],
    reason: "removed_streams",
  });
});

test("removal outranks every other change: a removal together with a sign-in change is held as removal", () => {
  const after = edited("amazon-0.2.18", (m) => {
    m.streams.pop();
    m.setup.credential_capture.fields.pop();
  });
  assert.equal((classifyUpdate(released("amazon-0.2.18"), after) as { reason: string }).reason, "removed_streams");
});

test("a field removed from a stream of real amazon 0.2.18 (minimal edit) is held: the update stops copying it", () => {
  const after = edited("amazon-0.2.18", (m) => {
    delete streamAt(m, 0).schema.properties[Object.keys(streamAt(m, 0).schema.properties)[1] as string];
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), { action: "hold", kinds: [], reason: "removed_streams" });
});

test("changed semantics, query, field types and compaction of real amazon 0.2.18 (minimal edits) install", () => {
  const before = released("amazon-0.2.18");
  for (const edit of [
    (m: Manifest) => { streamAt(m, 0).semantics = "mutable_state"; },
    (m: Manifest) => { streamAt(m, 0).query = { search: { lexical_fields: ["x"] } }; },
    (m: Manifest) => { streamAt(m, 0).required = true; },
    (m: Manifest) => { streamAt(m, 0).compaction_fingerprint = { exclude_keys: ["x"] }; },
    (m: Manifest) => { streamAt(m, 0).relationships = [{ name: "invented", stream: "orders" }]; },
    (m: Manifest) => { streamAt(m, 0).consent_time_field = "another_field"; },
    (m: Manifest) => { streamAt(m, 0).coverage_strategy = "changed"; },
    (m: Manifest) => {
      const [name] = Object.keys(streamAt(m, 0).schema.properties);
      streamAt(m, 0).schema.properties[String(name)] = { type: "integer" };
    },
    (m: Manifest) => { m.profiles = [{ name: "changed" }]; },
    (m: Manifest) => { m.mobile = { pageshim: { login_url: "https://example.test" } }; },
  ]) {
    assert.deepEqual(classifyUpdate(before, edited("amazon-0.2.18", edit)), AUTO, edit.toString());
  }
});

test("real pairs: steam, jellyfin, google-maps, twitter-archive and chatgpt updates within a major version install", () => {
  for (const [from, to] of [
    ["steam-0.1.33", "steam-0.1.44"],
    ["jellyfin-0.2.29", "jellyfin-0.2.42"],
    ["google-maps-0.1.34", "google-maps-0.1.41"],
    ["twitter-archive-0.1.42", "twitter-archive-0.1.43"],
    ["chatgpt-0.3.35", "chatgpt-0.3.52"],
  ] as const) {
    assert.deepEqual(classifyUpdate(released(from), released(to)), AUTO, to);
    assert.deepEqual(classifyUpdate(installed(released(from)), installed(released(to))), AUTO, `installed ${to}`);
  }
});

test("a new major version waits", () => {
  const major = edited("amazon-0.2.18", (m) => {
    m.version = "1.0.0";
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), major), heldFor("new_major_version"));
  const unreadable = edited("amazon-0.2.18", (m) => {
    m.version = "next";
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), unreadable), UNKNOWN);
});

test("another source, connector name or publisher waits, also when only the declaration says it", () => {
  const before = installed(released("amazon-0.2.18"));
  const moved = edited("amazon-0.2.18", (m) => {
    m.source.id = "https://registry.pdpp.dev/sources/amazon-other";
  });
  const renamed = edited("amazon-0.2.18", (m) => {
    m.connector_key = "amazon-other";
  });
  for (const after of [moved, renamed]) {
    assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), heldFor("different_publisher"));
  }
  const declaration = before.source_declaration as Record<string, unknown>;
  for (const other of [
    { publisher: { id: "https://example.test/other" } },
    { source: { kind: "connector", id: "https://registry.pdpp.dev/sources/amazon-other" } },
  ]) {
    const after = { ...before, source_declaration: { ...declaration, ...other } };
    assert.deepEqual(classifyUpdate(before, after), heldFor("different_publisher"), JSON.stringify(other));
  }
});

test("an update that names records differently waits", () => {
  const renumbered = edited("amazon-0.2.18", (m) => {
    m.capabilities = { ...m.capabilities, record_identity: { generation: 2 } };
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), renumbered), heldFor("renames_records"));
});

test("a changed primary key waits as renamed records, also when only the declaration says it", () => {
  const rekeyed = edited("amazon-0.2.18", (m) => {
    streamAt(m, 0).primary_key = [...streamAt(m, 0).primary_key, "extra"];
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), rekeyed), heldFor("renames_records"));
  const before = installed(released("amazon-0.2.18"));
  const declaration = before.source_declaration as { streams: Record<string, unknown>[] };
  const [first, ...others] = declaration.streams;
  const after = { ...before, source_declaration: { ...declaration, streams: [{ ...first, primary_key: ["other"] }, ...others] } };
  assert.deepEqual(classifyUpdate(before, after), heldFor("renames_records"));
});

test("another kind of credential, a value turned secret and a capture that may no longer be left out wait for sign-in", () => {
  const signIn = { action: "hold", kinds: [], reason: "sign_in" };
  const steam = released("steam-0.1.44");
  const capture = (change: (capture: Record<string, unknown> & { fields: Record<string, unknown>[] }) => void) =>
    edited("steam-0.1.44", (m) => change(m.setup.credential_capture as never));
  assert.deepEqual(classifyUpdate(steam, capture((c) => { c.kind = "access_token"; })), signIn);
  assert.deepEqual(classifyUpdate(steam, capture((c) => { c.fields[0]!.secret = c.fields[0]!.secret !== true; })), signIn);
  const extra = capture((c) => {
    c.required = false;
    for (const field of c.fields) field.required = false;
  });
  const insisted = capture((c) => { for (const field of c.fields) field.required = false; });
  assert.deepEqual(classifyUpdate(extra, insisted), signIn);
  assert.deepEqual(classifyUpdate(insisted, extra), AUTO);
});

test("a field gone inside an object or a list is a removal; a field added there installs", () => {
  const before = released("chatgpt-0.3.52");
  const nested = (change: (properties: Record<string, unknown>) => void) => edited("chatgpt-0.3.52", (m) => {
    const properties = streamAt(m, 0).schema.properties;
    change(properties);
  });
  const object = { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } };
  for (const shape of [object, { type: "array", items: object }]) {
    const withShape = nested((p) => { p.invented = shape; });
    const fewer = { type: "object", properties: { a: { type: "string" } } };
    const gone = nested((p) => { p.invented = shape === object ? fewer : { type: "array", items: fewer }; });
    assert.equal((classifyUpdate(withShape, gone) as { reason: string }).reason, "removed_streams");
    assert.deepEqual(classifyUpdate(gone, withShape), AUTO);
  }
  assert.deepEqual(classifyUpdate(before, structuredClone(before)), AUTO);
});

test("a capability the classifier does not know holds", () => {
  for (const value of [true, { anything: 1 }]) {
    const after = edited("amazon-0.2.18", (m) => {
      m.capabilities = { ...m.capabilities, some_new_capability: value };
    });
    assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), UNKNOWN);
  }
});

test("new words for a deployment setting are not a new sign-in; a new setting is", () => {
  const setting = (...entries: Record<string, unknown>[]) => edited("amazon-0.2.18", (m) => {
    (m.setup as unknown as Record<string, unknown>).deployment_config = entries;
    m.capabilities = { ...m.capabilities, auth: { kind: "oauth", deployment_config: entries } };
  });
  const before = setting({ logical_key: "client_id", label: "Client ID" });
  assert.deepEqual(classifyUpdate(before, setting({ logical_key: "client_id", label: "The client ID" })), AUTO);
  assert.equal(
    (classifyUpdate(before, setting({ logical_key: "client_id" }, { logical_key: "client_secret" })) as { reason: string }).reason,
    "sign_in"
  );
});

test("a new scope or address of a sign-in waits for access, a new kind or required value of it for sign-in", () => {
  const auth = (value: Record<string, unknown>) => edited("amazon-0.2.18", (m) => {
    m.capabilities = { ...m.capabilities, auth: value };
  });
  const before = auth({ kind: "oauth", scopes: ["read"], token_url: "https://a.test", required: ["TOKEN"] });
  const reasonOf = (change: Record<string, unknown>) =>
    (classifyUpdate(before, auth({ ...(before.capabilities?.auth as object), ...change })) as { reason?: string }).reason;
  assert.equal(reasonOf({ scopes: ["read", "write"] }), "permissions");
  assert.equal(reasonOf({ token_url: "https://b.test" }), "permissions");
  assert.equal(reasonOf({ kind: "env" }), "sign_in");
  assert.equal(reasonOf({ required: ["TOKEN", "SECOND"] }), "sign_in");
  assert.equal(reasonOf({ required: [] }), undefined);
  assert.equal(reasonOf({ provider_identity_label: "Said another way" }), undefined);
});

test("when it cannot tell, it holds: a manifest with no stream list and non-manifests", () => {
  const noStreams = edited("amazon-0.2.18", (m) => {
    Reflect.deleteProperty(m, "streams");
  });
  for (const after of [noStreams, null, "x", [], {}]) {
    assert.equal(classifyUpdate(released("amazon-0.2.18"), after).action, "hold");
  }
  assert.equal(classifyUpdate(undefined, released("amazon-0.2.18")).action, "hold");
});

test("one reason is given: removal, then sign-in, then access, then publisher, then major version", () => {
  const verdictOf = (edit: (m: Manifest) => void) => classifyUpdate(released("amazon-0.2.18"), edited("amazon-0.2.18", edit));
  const signIn = (m: Manifest) => m.setup.credential_capture.fields.push({ name: "otp", type: "text", required: true, secret: true });
  const access = (m: Manifest) => { m.runtime_requirements.bindings.filesystem = { required: true }; };
  const publisher = (m: Manifest) => { m.source.id = "https://registry.pdpp.dev/sources/other"; };
  const major = (m: Manifest) => { m.version = "1.0.0"; };
  assert.equal((verdictOf((m) => { access(m); signIn(m); }) as { reason: string }).reason, "sign_in");
  assert.equal((verdictOf((m) => { publisher(m); access(m); }) as { reason: string }).reason, "permissions");
  assert.deepEqual(verdictOf((m) => { major(m); publisher(m); }), heldFor("different_publisher"));
  const all = edited("amazon-0.2.18", (m) => { major(m); publisher(m); access(m); signIn(m); m.streams.pop(); });
  assert.deepEqual(updateHoldReasons(released("amazon-0.2.18"), all), [
    "removed_streams",
    "sign_in",
    "permissions",
    "different_publisher",
    "new_major_version",
  ]);
  assert.deepEqual(updateHoldReasons(released("amazon-0.2.17"), released("amazon-0.2.18")), []);
});

test("a top-level or stream key the classifier does not know, added or changed, holds (real amazon 0.2.18, minimal edits)", () => {
  const before = released("amazon-0.2.18");
  for (const edit of [
    (m: Manifest) => { m.some_new_top_level_key = { anything: true }; },
    (m: Manifest) => { streamAt(m, 0).some_new_stream_key = 1; },
    (m: Manifest) => { m.streams.push({ ...streamAt(m, 2), name: "extra", some_new_stream_key: 1 }); },
  ]) {
    assert.deepEqual(classifyUpdate(before, edited("amazon-0.2.18", edit)), UNKNOWN);
  }
});


test("the exact candidate bytes decide: a changed copy of an installable manifest is judged on its own", () => {
  const before = released("amazon-0.2.17");
  const after = released("amazon-0.2.18");
  assert.deepEqual(classifyUpdate(before, structuredClone(after)), AUTO);
  const tampered = structuredClone(after);
  tampered.runtime_requirements.bindings.filesystem = { required: true };
  assert.equal(classifyUpdate(before, tampered).action, "hold");
});

/** The manifest as this server holds it: the profile bound to the declaration built from the given members. */
function installed(profile: Manifest, ...siblings: Manifest[]): Record<string, unknown> {
  const sourceDeclarationBuffer: Uint8Array = serializeSourceDeclaration(buildSourceDeclaration([profile, ...siblings]));
  return catalogManifest({ manifest: profile, sourceDeclarationBuffer }) as Record<string, unknown>;
}


test("new words and added fields install, though the built declaration changes with them", () => {
  const before = released("amazon-0.2.18");
  const described = edited("amazon-0.2.18", (m) => {
    streamAt(m, 0).description = "Said another way.";
  });
  const grown = edited("amazon-0.2.18", (m) => {
    streamAt(m, 0).schema.properties.invented_extra = { type: "string" };
  });
  for (const after of [described, grown]) {
    assert.notDeepEqual(installed(before).source_declaration, installed(after).source_declaration);
    assert.deepEqual(classifyUpdate(installed(before), installed(after)), { action: "auto" });
  }
});

test("an install recorded without a declaration, or an update that drops it, waits", () => {
  const before = installed(released("amazon-0.2.18"));
  const bare = { ...before };
  delete bare.source_declaration;
  assert.deepEqual(classifyUpdate(before, bare), UNKNOWN);
  assert.deepEqual(classifyUpdate(bare, before), UNKNOWN);
});

test("a list only another connector of the source collects may grow and change, but not go", () => {
  const profile = released("amazon-0.2.18");
  const sibling = (edit: (stream: ManifestStream) => void = () => undefined): Manifest =>
    edited("amazon-0.2.18", (m) => {
      m.connector_key = `${String(m.connector_key)}-other`;
      m.streams = [{ ...streamAt(m, 0), name: "invented_sibling_list" }];
      edit(streamAt(m, 0));
    });
  const before = installed(profile, sibling());
  const retyped = sibling((stream) => {
    const [name] = Object.keys(stream.schema.properties);
    stream.schema.properties[String(name)] = { type: "boolean" };
  });
  assert.deepEqual(classifyUpdate(before, installed(profile, retyped)), AUTO);
  assert.equal((classifyUpdate(before, installed(profile)) as { reason: string }).reason, "removed_streams");
});

test("what only the declaration says is judged by the same rules as the manifest", () => {
  const before = installed(released("amazon-0.2.18"));
  const declaration = before.source_declaration as { streams: Record<string, unknown>[] };
  const [first, ...others] = declaration.streams;
  const withDeclaration = (change: Record<string, unknown>) => ({ ...before, source_declaration: { ...declaration, ...change } });
  const withFirst = (change: Record<string, unknown>) => withDeclaration({ streams: [{ ...first, ...change }, ...others] });
  const reasonOf = (after: unknown) => (classifyUpdate(before, after) as { reason?: string }).reason ?? "auto";

  assert.equal(reasonOf(withFirst({ description: "Said another way." })), "auto");
  assert.equal(reasonOf(withFirst({ relationships: [{ invented: true }] })), "auto");
  assert.equal(reasonOf(withDeclaration({ streams: [...declaration.streams, { ...first, name: "invented_kind" }] })), "auto");
  assert.equal(reasonOf(withDeclaration({ streams: others })), "removed_streams");
  assert.equal(reasonOf(withFirst({ schema: { type: "object", properties: {} } })), "removed_streams");
  const tools = (requirement: unknown) => ({ "https://example.test/tools": { runtime_requirements: requirement } });
  assert.equal(reasonOf(withDeclaration({ extensions: tools({ bindings: { filesystem: {} } }) })), "permissions");
  assert.equal(reasonOf(withDeclaration({ extensions: { "https://example.test/tools": { invented: 1 } } })), "unknown");
  assert.equal(reasonOf(withDeclaration({ invented_key: true })), "unknown");
});
