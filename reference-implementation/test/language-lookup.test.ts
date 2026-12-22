// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { displayInLanguage, isValidLanguageTag, lookupDisplayText, parseUiLocales } from "../server/language-lookup.ts";

test("parseUiLocales keeps valid tags in order and drops invalid ones", () => {
  assert.deepEqual(parseUiLocales("es-MX es-MX- en"), ["es-MX", "en"]);
  assert.deepEqual(parseUiLocales("  fr   de-DE "), ["fr", "de-DE"]);
  assert.deepEqual(parseUiLocales("es-MX es-mx"), ["es-MX"]);
  for (const none of ["", undefined, 42]) {
    assert.deepEqual(parseUiLocales(none), []);
  }
});

test("isValidLanguageTag rejects malformed tags", () => {
  assert.equal(isValidLanguageTag("es-MX"), true);
  for (const tag of ["es-MX-", "-es", "*", ""]) {
    assert.equal(isValidLanguageTag(tag), false);
  }
});

test("lookup shortens a tag until a key matches, without regard to case", () => {
  const map = { ES: "Datos", en: "Data" };
  assert.deepEqual(lookupDisplayText(map, ["es-MX", "en"], "en"), { languageTag: "ES", text: "Datos" });
  assert.deepEqual(lookupDisplayText(map, ["fr", "en-US"], "ES"), { languageTag: "en", text: "Data" });
  assert.equal(lookupDisplayText({ en: "Data", zh: "ZH" }, ["zh-a-extend"], "en")?.text, "ZH");
  assert.equal(lookupDisplayText({ en: "Data", es: "Datos", "es-MX": "Datos MX" }, ["es-MX"], "en")?.text, "Datos MX");
});

test("the declared default language decides when no requested language matches", () => {
  const map = { es: "Datos", EN: "Data" };
  assert.deepEqual(lookupDisplayText(map, ["fr"], "en"), { languageTag: "EN", text: "Data" });
  assert.deepEqual(lookupDisplayText(map, [], "en"), { languageTag: "EN", text: "Data" });
  assert.equal(lookupDisplayText(map, ["fr"]), null, "with no default language no version is guessed");
});

test("a plain string is in the default language, or in none that the declaration states", () => {
  assert.deepEqual(lookupDisplayText("Data", ["es"], "en"), { languageTag: "en", text: "Data" });
  assert.deepEqual(lookupDisplayText("Data", ["es"]), { languageTag: null, text: "Data" });
});

test("non-display values resolve to null so callers keep their fallback", () => {
  for (const value of [undefined, {}, { en: 3 }, ["en"]]) {
    assert.equal(lookupDisplayText(value, ["en"], "en"), null);
  }
});

test("displayInLanguage chooses one version of every value and leaves absent ones out", () => {
  assert.deepEqual(
    displayInLanguage({ fields: { at: { meaning: { en: "When", es: "Cuando" } } }, label: { en: "Plays", es: "Canciones" } }, ["es"], "en"),
    { fields: { at: { meaning: "Cuando" } }, label: "Canciones" }
  );
  assert.equal(displayInLanguage(undefined, [], "en"), undefined);
});

test("a request cannot make the language list arbitrarily long", () => {
  const many = Array.from({ length: 1000 }, (_, index) => `aa-${index}`);
  assert.deepEqual(parseUiLocales(many.join(" ")), many.slice(0, 20));
  assert.deepEqual(parseUiLocales(`${"aa-".repeat(1000)}aa fr`), ["fr"]);
});

test("shortening a requested tag never ends at a single letter", () => {
  assert.equal(lookupDisplayText({ en: "Artists", x: "Private" }, ["x-private"], "en")?.text, "Artists");
});
