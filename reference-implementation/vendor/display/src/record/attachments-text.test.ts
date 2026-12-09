// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { attachmentsText } from "./attachments-text.ts";
import { buildRecordPreview } from "./record-preview.ts";

const ids = { attachment_ids: ["f1", "f2", "f3"] };
const named = { files: [{ filename: "a" }, { filename: "b" }, { filename: "c" }] };

test("names, when the manifest says where they are: at most two, then the rest counted", () => {
  const declared = [{ field: "files", nameKey: "filename" }];
  assert.equal(attachmentsText(named, declared), "a, b, and 1 more");
  assert.equal(attachmentsText({ files: [{ filename: "report.pdf" }, { filename: "photo.jpg" }, ...Array.from({ length: 3 }, (_, i) => ({ filename: `x${i}` }))] }, declared), "report.pdf, photo.jpg, and 3 more");
  assert.equal(attachmentsText({ files: [{ filename: "a" }, { filename: "b" }] }, declared), "a and b");
  assert.equal(attachmentsText({ files: [{ filename: "a" }] }, declared), "a");
});

test("bare references, or objects with no name, are counted", () => {
  assert.equal(attachmentsText(ids, [{ field: "attachment_ids" }]), "3 files");
  assert.equal(attachmentsText({ attachment_ids: ["f1"] }, [{ field: "attachment_ids" }]), "1 file");
  assert.equal(attachmentsText({ attachment_ids: Array(1234).fill("ref") }, [{ field: "attachment_ids" }]), "1,234 files");
  // A name key was declared but no item carries one: count, never print an id.
  assert.equal(attachmentsText({ files: [{ id: "x" }, { id: "y" }] }, [{ field: "files", nameKey: "filename" }]), "2 files");
  assert.equal(attachmentsText({ files: [{ filename: null }, { filename: "" }] }, [{ field: "files", nameKey: "filename" }]), "2 files");
  // Without a declared name key an object's fields are not guessed at.
  assert.equal(attachmentsText(named, [{ field: "files" }]), "3 files");
});

test("some files named and some not: the named first, the rest counted", () => {
  const declared = [{ field: "files", nameKey: "filename" }];
  assert.equal(attachmentsText({ files: [{ filename: "a" }, { id: "y" }, { filename: "c" }] }, declared), "a, c, and 1 more");
  assert.equal(attachmentsText({ files: [{ id: "y" }, { filename: "a" }, { filename: null }] }, declared), "a and 2 more");
  assert.equal(attachmentsText({ files: [{ filename: "a" }, { id: "y" }] }, declared), "a and 1 more");
});

test("nothing declared, nothing in the list, or a value that is not a list: no text", () => {
  assert.equal(attachmentsText(ids, []), undefined);
  assert.equal(attachmentsText({ attachment_ids: [] }, [{ field: "attachment_ids" }]), undefined);
  assert.equal(attachmentsText({ attachment_ids: null }, [{ field: "attachment_ids" }]), undefined);
  assert.equal(attachmentsText({ attachment_ids: "f1" }, [{ field: "attachment_ids" }]), undefined);
});

test("the preview carries the text, so every list and the conversation word it the same way", () => {
  const roles = { content: "primary-title", role: "actor" } as const;
  const preview = buildRecordPreview("message", { content: "", role: "user", ...ids }, null, roles, [{ field: "attachment_ids" }]);
  assert.equal(preview?.attachments, "3 files");
  assert.equal(buildRecordPreview("message", { content: "", role: "user", ...ids }, null, roles)?.attachments, undefined);
});
