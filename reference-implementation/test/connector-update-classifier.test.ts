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
import { classifyUpdate } from "../server/connector-install/update-classifier.ts";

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

test("a public listing tier change alone does not hold an update to an existing connector", () => {
  const withTier = (tier: string) => edited("amazon-0.2.18", (m) => {
    m.capabilities = { ...m.capabilities, public_listing: { tier } };
  });
  const before = withTier("supported");
  for (const tier of ["preview", "development"]) {
    assert.deepEqual(classifyUpdate(before, withTier(tier)), { action: "auto" });
  }
  assert.deepEqual(classifyUpdate(before, withTier("unrecognized-tier")), {
    action: "hold",
    kinds: [],
    reason: "unknown",
  });
  const withOtherListingChange = withTier("development");
  withOtherListingChange.capabilities!.public_listing = { tier: "development", other: true };
  assert.deepEqual(classifyUpdate(before, withOtherListingChange), {
    action: "hold",
    kinds: [],
    reason: "unknown",
  });
});

test("saying that the connector handles a moved start date does not hold an update to an existing connector", () => {
  const saying = (value: unknown) => edited("amazon-0.2.18", (m) => {
    m.capabilities = { ...m.capabilities, handles_moved_start_date: value };
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), saying(true)), { action: "auto" });
  assert.deepEqual(classifyUpdate(saying(true), released("amazon-0.2.18")), { action: "auto" });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), saying("yes")), { action: "hold", kinds: [], reason: "unknown" });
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

test("real pair: chatgpt 0.2.35 to 0.2.37 adds a stream, so it is held and names the new kind", () => {
  assert.deepEqual(classifyUpdate(released("chatgpt-0.2.35"), released("chatgpt-0.2.37")), {
    action: "hold",
    kinds: ["Your ChatGPT plan"],
    reason: "new_streams",
  });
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

test("a field removed from a stream of real amazon 0.2.18 (minimal edit) is held: it cannot be told apart from a lost field", () => {
  const after = edited("amazon-0.2.18", (m) => {
    delete streamAt(m, 0).schema.properties[Object.keys(streamAt(m, 0).schema.properties)[1] as string];
  });
  assert.deepEqual(classifyUpdate(released("amazon-0.2.18"), after), { action: "hold", kinds: [], reason: "unknown" });
});

test("a changed primary key on real amazon 0.2.18 (minimal edit) is held", () => {
  const after = edited("amazon-0.2.18", (m) => {
    streamAt(m, 0).primary_key = [...streamAt(m, 0).primary_key, "extra"];
  });
  assert.equal((classifyUpdate(released("amazon-0.2.18"), after) as { reason: string }).reason, "unknown");
});

test("when it cannot tell, it holds: a changed source identity, a manifest with no stream list, and non-manifests", () => {
  const moved = edited("amazon-0.2.18", (m) => {
    m.source.id = "https://registry.pdpp.dev/sources/amazon-other";
  });
  const noStreams = edited("amazon-0.2.18", (m) => {
    Reflect.deleteProperty(m, "streams");
  });
  for (const after of [moved, noStreams, null, "x", [], {}]) {
    assert.equal(classifyUpdate(released("amazon-0.2.18"), after).action, "hold");
  }
  assert.equal(classifyUpdate(undefined, released("amazon-0.2.18")).action, "hold");
});

test("precedence is explicit and one reason is given: removal, then sign-in, then permissions, then new kind, then unplaceable", async () => {
  const { HOLD_PRECEDENCE } = await import("../server/connector-install/update-classifier.ts");
  assert.deepEqual(HOLD_PRECEDENCE, ["removed_streams", "sign_in", "permissions", "new_streams", "unknown"]);
  const reasonOf = (after: Manifest) => (classifyUpdate(released("amazon-0.2.18"), after) as { reason: string }).reason;
  // Different access and a new sign-in field together: the person will feel signing in again, so sign-in wins.
  assert.equal(
    reasonOf(edited("amazon-0.2.18", (m) => {
      m.runtime_requirements.bindings.filesystem = { required: true };
      m.setup.credential_capture.fields.push({ name: "otp", type: "text", required: true, secret: true });
    })),
    "sign_in"
  );
  // Different access with a new stream: access wins over the new kind.
  assert.equal(
    reasonOf(edited("amazon-0.2.18", (m) => {
      m.runtime_requirements.bindings.filesystem = { required: true };
      m.streams.push({ ...streamAt(m, 2), name: "extra" });
    })),
    "permissions"
  );
  // A new stream with a change it cannot place: the new kind wins.
  assert.equal(
    reasonOf(edited("amazon-0.2.18", (m) => {
      m.streams.push({ ...streamAt(m, 2), name: "extra" });
      m.source.id = "https://registry.pdpp.dev/sources/other";
    })),
    "new_streams"
  );
});

test("allow-list: a key the classifier does not know, added or changed, holds as unplaceable (real amazon 0.2.18, minimal edits)", () => {
  const before = released("amazon-0.2.18");
  for (const edit of [
    (m: Manifest) => { m.some_new_top_level_key = { anything: true }; },
    (m: Manifest) => { m.mobile = { added: true }; },
    (m: Manifest) => { m.profiles = [{ name: "changed" }]; },
    (m: Manifest) => { m.capabilities = { ...m.capabilities, refresh_policy: { recommended_mode: "manual" } }; },
    (m: Manifest) => { streamAt(m, 0).some_new_stream_key = 1; },
    (m: Manifest) => { streamAt(m, 0).coverage_strategy = "changed"; },
    (m: Manifest) => { streamAt(m, 0).query = { search: { lexical_fields: ["x"] } }; },
  ]) {
    const verdict = classifyUpdate(before, edited("amazon-0.2.18", edit));
    assert.deepEqual(verdict, { action: "hold", kinds: [], reason: "unknown" });
  }
});

test("allow-list: an existing schema property whose type changes holds; a property added alongside does not make it safe", () => {
  const [referenceStream] = released("amazon-0.2.18").streams;
  assert.ok(referenceStream, "released Amazon fixture needs a stream");
  const [property] = Object.keys(referenceStream.schema.properties);
  assert.ok(property, "released Amazon fixture needs an existing schema property");
  const verdict = classifyUpdate(
    released("amazon-0.2.18"),
    edited("amazon-0.2.18", (m) => {
      streamAt(m, 0).schema.properties[property] = { type: "integer", changed: true };
      streamAt(m, 0).schema.properties.brand_new = { type: "string" };
    })
  );
  assert.deepEqual(verdict, { action: "hold", kinds: [], reason: "unknown" });
});

test("allow-list: the exact candidate bytes decide: the same classification of a manifest is the same for equal bytes, and differs for a changed copy", () => {
  const before = released("amazon-0.2.17");
  const after = released("amazon-0.2.18");
  assert.deepEqual(classifyUpdate(before, structuredClone(after)), { action: "auto" });
  const tampered = structuredClone(after);
  const [tamperedStream] = tampered.streams;
  assert.ok(tamperedStream, "released Amazon fixture needs a stream");
  tamperedStream.primary_key = [...tamperedStream.primary_key, "extra"];
  assert.equal(classifyUpdate(before, tampered).action, "hold");
});

/** The manifest as this server holds it: the profile bound to the declaration built from the given members. */
function installed(profile: Manifest, ...siblings: Manifest[]): Record<string, unknown> {
  const sourceDeclarationBuffer: Uint8Array = serializeSourceDeclaration(buildSourceDeclaration([profile, ...siblings]));
  return catalogManifest({ manifest: profile, sourceDeclarationBuffer }) as Record<string, unknown>;
}

const UNKNOWN = { action: "hold", kinds: [], reason: "unknown" };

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

test("a changed field type, changed semantics or another publisher waits for the person", () => {
  const before = installed(released("amazon-0.2.18"));
  const typed = edited("amazon-0.2.18", (m) => {
    const [name] = Object.keys(streamAt(m, 0).schema.properties);
    streamAt(m, 0).schema.properties[String(name)] = { type: "boolean" };
  });
  const semantics = edited("amazon-0.2.18", (m) => {
    const stream = streamAt(m, 0);
    stream.semantics = stream.semantics === "append_only" ? "mutable_state" : "append_only";
  });
  for (const after of [typed, semantics]) assert.deepEqual(classifyUpdate(before, installed(after)), UNKNOWN);

  const declaration = before.source_declaration as Record<string, unknown>;
  for (const other of [{ publisher: { id: "https://example.test/other" } }, { protocol_version: "0.2.0" }]) {
    const after = { ...before, source_declaration: { ...declaration, ...other } };
    assert.deepEqual(classifyUpdate(before, after), UNKNOWN, JSON.stringify(other));
  }
  const bare = { ...before };
  delete bare.source_declaration;
  assert.deepEqual(classifyUpdate(before, bare), UNKNOWN);
  assert.deepEqual(classifyUpdate(bare, before), UNKNOWN);
});

test("a change to a list only another connector of the source collects waits for the person", () => {
  const profile = released("amazon-0.2.18");
  const sibling = (edit: (stream: ManifestStream) => void = () => undefined): Manifest =>
    edited("amazon-0.2.18", (m) => {
      m.connector_key = `${String(m.connector_key)}-other`;
      m.streams = [{ ...streamAt(m, 0), name: "invented_sibling_list" }];
      edit(streamAt(m, 0));
    });
  const before = installed(profile, sibling());
  const reworded = sibling((stream) => {
    stream.description = "Said another way.";
  });
  assert.deepEqual(classifyUpdate(before, installed(profile, reworded)), { action: "auto" });
  const grown = sibling((stream) => {
    stream.schema.properties.invented_extra = { type: "string" };
  });
  assert.deepEqual(classifyUpdate(before, installed(profile, grown)), { action: "auto" });
  const retyped = sibling((stream) => {
    const [name] = Object.keys(stream.schema.properties);
    stream.schema.properties[String(name)] = { type: "boolean" };
  });
  assert.deepEqual(classifyUpdate(before, installed(profile, retyped)), UNKNOWN);
  assert.deepEqual(classifyUpdate(before, installed(profile)), UNKNOWN);
});

test("ChatGPT 0.3.35 to 0.3.52 waits: messages changed from an append-only list to a mutable one", () => {
  const before = installed(released("chatgpt-0.3.35"));
  const after = installed(released("chatgpt-0.3.52"));
  assert.equal(classifyUpdate(before, after).action, "hold");
  // Also when only the declaration says it.
  assert.deepEqual(classifyUpdate(before, { ...before, source_declaration: after.source_declaration }), UNKNOWN);
});

test("what only the declaration says is judged by the same rules as the manifest", () => {
  const before = installed(released("amazon-0.2.18"));
  const declaration = before.source_declaration as { streams: Record<string, unknown>[] };
  const [first, ...others] = declaration.streams;
  const withDeclaration = (change: Record<string, unknown>) => ({ ...before, source_declaration: { ...declaration, ...change } });
  const withFirst = (change: Record<string, unknown>) => withDeclaration({ streams: [{ ...first, ...change }, ...others] });

  const worded = [withFirst({ description: "Said another way." }), withDeclaration({ declaration_version: "other" })];
  for (const after of worded) assert.deepEqual(classifyUpdate(before, after), { action: "auto" });
  const meant = [
    withFirst({ relationships: [{ invented: true }] }),
    withFirst({ selection: { fields: false, resources: false } }),
    withDeclaration({ streams: others }),
    withDeclaration({ streams: [...declaration.streams, { ...first, name: "invented_kind" }] }),
    withDeclaration({ extensions: { "https://example.test/tools": {} } }),
  ];
  for (const after of meant) assert.deepEqual(classifyUpdate(before, after), UNKNOWN, JSON.stringify(after).slice(0, 200));
});
