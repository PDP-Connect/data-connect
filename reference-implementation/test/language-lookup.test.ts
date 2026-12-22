// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { isValidLanguageTag, languagePriorityList, lookupDisplayText, parseUiLocales } from "../server/language-lookup.ts";

test("parseUiLocales keeps valid tags in order and drops invalid ones", () => {
  assert.deepEqual(parseUiLocales("es-MX es-MX- en"), ["es-MX", "en"]);
  assert.deepEqual(parseUiLocales("  fr   de-DE "), ["fr", "de-DE"]);
  assert.deepEqual(parseUiLocales("es-MX es-mx"), ["es-MX"]);
  assert.deepEqual(parseUiLocales(""), []);
  assert.deepEqual(parseUiLocales(undefined), []);
  assert.deepEqual(parseUiLocales(42), []);
});

test("isValidLanguageTag rejects malformed tags", () => {
  assert.equal(isValidLanguageTag("es-MX"), true);
  assert.equal(isValidLanguageTag("es-MX-"), false);
  assert.equal(isValidLanguageTag("-es"), false);
  assert.equal(isValidLanguageTag("*"), false);
  assert.equal(isValidLanguageTag(""), false);
});

test("owner language comes before ui_locales", () => {
  assert.deepEqual(languagePriorityList("fr", "es-MX en"), ["fr", "es-MX", "en"]);
  assert.deepEqual(languagePriorityList("es-mx", "es-MX en"), ["es-mx", "en"]);
  assert.deepEqual(languagePriorityList(undefined, "es-MX"), ["es-MX"]);
  assert.deepEqual(languagePriorityList("not a tag!", "es"), ["es"]);
});

test("lookup truncates subtags and matches keys case-insensitively", () => {
  const map = { ES: "Datos", en: "Data" };
  assert.deepEqual(lookupDisplayText(map, ["es-MX", "en"]), { value: map, text: "Datos", languageTag: "ES" });
  assert.deepEqual(lookupDisplayText(map, ["fr", "en-US"]), { value: map, text: "Data", languageTag: "en" });
});

test("lookup prefers the most specific match for an earlier priority tag", () => {
  const map = { es: "Datos", "es-MX": "Datos MX", en: "Data" };
  assert.equal(lookupDisplayText(map, ["es-MX"])?.text, "Datos MX");
  assert.equal(lookupDisplayText(map, ["es-AR", "en"])?.text, "Datos");
});

test("plain strings pass through with no language tag", () => {
  assert.deepEqual(lookupDisplayText("Data", ["es"]), { value: "Data", text: "Data", languageTag: null });
});

test("fallback is the und entry, else the first declared entry", () => {
  assert.equal(lookupDisplayText({ und: "Data", es: "Datos" }, ["fr"])?.languageTag, "und");
  assert.equal(lookupDisplayText({ es: "Datos", en: "Data" }, ["fr"])?.text, "Datos");
  assert.equal(lookupDisplayText({ es: "Datos" }, [])?.text, "Datos");
});

test("non-display values resolve to null so callers keep their fallback", () => {
  assert.equal(lookupDisplayText(undefined, ["en"]), null);
  assert.equal(lookupDisplayText({}, ["en"]), null);
  assert.equal(lookupDisplayText({ en: 3 }, ["en"]), null);
  assert.equal(lookupDisplayText(["en"], ["en"]), null);
});
