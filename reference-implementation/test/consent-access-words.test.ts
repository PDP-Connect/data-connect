// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { consentAccessWords } from "../server/routes/as-consent-ui-helpers.ts";
test("consent uses permission expiry, never a data-retention duration, for how long access lasts", () => {
  assert.equal(consentAccessWords("continuous"), "The end date will be shown when you review this request.");
  assert.equal(consentAccessWords("continuous", null), "Until you remove it.");
  assert.equal(consentAccessWords("continuous", "2027-01-02T12:00:00Z"), "Until Jan\u00a02,\u00a02027.");
  assert.equal(consentAccessWords("single_use"), "The end date will be shown when you review this request.");
  assert.equal(consentAccessWords("single_use", "2027-01-02T12:00:00Z"), "Until Jan\u00a02,\u00a02027.");
  assert.equal(consentAccessWords("one_time"), "The end date is not known yet.");
  assert.equal(consentAccessWords(undefined), "The end date is not known yet.");
});

test("the console review, console picker and server pages use the shared approval words", async () => {
  const { readFileSync } = await import("node:fs");
  const shared = await import("@pdpp/display");
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  // The two programs that draw an approval: the server's own page and the console's ConsentScreen.
  // The console review (/apps/approvals/<id>) draws a single request through ConsentScreen.
  // ConsentScreen is three files: the review, the picker and what both draw.
  const server_ = "../server/routes/as-consent-ui-helpers.ts";
  const screen = ["consent-screen-client.tsx", "consent-picker.tsx", "consent-screen-parts.tsx"]
    .map(file => `../../apps/console/src/components/consent-screen/${file}`);
  const renderers = [server_, ...screen];
  /** The names a file takes from the shared package, whichever import block holds them. */
  const sharedNames = (source: string) => [...source.matchAll(/import \{([^}]*)\} from "(?:@pdpp\/display|[^"]*vendor\/display\/src\/identity\/approval-words\.ts)";/g)].map(match => match[1]).join(",");
  const review = "../../apps/console/src/app/(console)/apps/approvals/[approvalId]/approval-review.tsx";
  assert.match(read(review), /<ConsentScreen\b/, "the console review draws the shared consent screen");
  const sharedImports = [
    "approvalLabels",
    "approvalDuration",
    "approvalCopies",
    "approvalPickerNote",
    "approvalReviewNote",
    "approvalSummaryLine",
    "approvalBarPinned",
    "approvalIdentity",
  ];
  const sharedText = [
    shared.approvalLabels.identity,
    shared.approvalLabels.read,
    shared.approvalLabels.types,
    shared.approvalLabels.duration,
    shared.approvalLabels.after,
    shared.approvalLabels.allow,
    shared.approvalLabels.deny,
    shared.approvalLabels.technical,
    shared.approvalDurationWords.ongoing,
    shared.approvalPickerNote,
    shared.approvalReviewNote,
    shared.unverifiedAppWarning,
    "may keep what it has already read.",
  ];
  for (const [renderer, imports] of [["the server page", sharedNames(read(server_))], ["ConsentScreen", screen.map(file => sharedNames(read(file))).join(",")]] as const) {
    for (const name of sharedImports) {
      assert.match(imports, new RegExp(`\\b${name}\\b`), `${renderer} imports ${name}`);
    }
  }
  for (const renderer of [...renderers, review]) {
    const source = read(renderer);
    for (const text of sharedText) {
      for (const quoted of [`"${text}"`, `>${text}<`]) {
        assert.ok(!source.includes(quoted), `${renderer} uses the shared wording for ${text}`);
      }
    }
  }
  // The purpose shares its formatter. The server names accounts against the full inventory.
  const reviewModel = read("../../apps/console/src/app/(console)/apps/approvals/[approvalId]/review-consent-model.ts");
  for (const [renderer, source, names] of [
    [server_, read(server_), ["approvalPurpose", "connectionPresentationNames"]],
    ["ConsentScreen", screen.map(read).join("\n"), ["approvalPurpose"]],
    ["review-consent-model.ts", reviewModel, []],
  ] as const) {
    const imports = sharedNames(source);
    for (const name of names) assert.match(imports, new RegExp(`\\b${name}\\b`), `${renderer} imports ${name}`);
    for (const typed of ["says this is for:", " says: “", "says it wants your data", "It says it will:", "Account ending in"]) {
      assert.ok(!source.includes(typed), `${renderer} has no copy of "${typed}"`);
    }
  }
  assert.match(read(server_), /\blabelsForConnectionBindings\(/, "the server assigns labels against the connection inventory");
  assert.doesNotMatch(reviewModel, /\b(?:connectionAccountLabels|connectionPresentationNames)\b/, "the console uses the labels supplied by the server");
  assert.equal(shared.approvalPurpose("Scene Assistant", "Plan meals."), "Scene Assistant says: “Plan meals.”");
  // Only the server page asks for this tick, so only it carries the sentence; any copy of it would drift.
  const server = read(server_);
  assert.match(server.split('} from "@pdpp/display";')[0] ?? "", /\bapprovalConfirmation\b/, "the server page imports the confirmation sentence");
  assert.ok(server.includes("${approvalConfirmation}"), "the server page draws the shared confirmation sentence");
  assert.ok(!server.includes(shared.approvalConfirmation), "the server page has no copy of the confirmation sentence");
});

test("the Allow bar's summary line is one shared sentence", async () => {
  const { approvalDuration, approvalEndSentence, approvalSummaryLine } = await import("@pdpp/display");
  assert.equal(approvalSummaryLine(2, approvalDuration("continuous", "2027-02-27T00:00:00Z")), "2 data sources · until Feb\u00a027,\u00a02027");
  assert.equal(approvalSummaryLine(1, approvalDuration("continuous", null)), "1 data source · until you remove it");
  // An end not known yet stays under "For how long"; the bar does not repeat it.
  assert.equal(approvalSummaryLine(3, approvalDuration("continuous")), "3 data sources");
  // The end the person agrees to: one phrase for the bar, the sentence under the lengths and the app's page.
  const now = Date.parse("2026-12-03T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  const clock = { now, timeZone: "America/Chicago" };
  assert.equal(approvalSummaryLine(1, approvalEndSentence(now + 90 * day, clock)), "1 data source · until Mar\u00a03,\u00a02027");
  assert.equal(approvalSummaryLine(1, approvalEndSentence(null, clock)), "1 data source · until you remove it");
  assert.equal(approvalSummaryLine(1, approvalEndSentence(now + day, clock)), "1 data source · until Dec\u00a04,\u00a06:00\u00a0AM");
  assert.equal(approvalEndSentence(now + day, { ...clock, language: "en-GB" }), "Until 4\u00a0Dec,\u00a06:00.");
  assert.equal(approvalEndSentence("2027-03-03T23:59:59.999Z", { timeZone: "UTC", includeTime: true }), "Until Mar\u00a03,\u00a02027,\u00a011:59\u00a0PM.");
});

test("approval purpose displays known codes, prefers free text and omits unknown codes and addresses", async () => {
  const { approvalPurpose } = await import("@pdpp/display");
  const app = "Practice Reader";
  const code = "https://pdpp.dev/purpose/personalization";
  assert.equal(approvalPurpose(app, null, code), "Practice Reader says it wants your data to personalize what it shows you.");
  assert.equal(approvalPurpose(app, null, "assist.search"), "Practice Reader says it wants your data to find what you asked for.");
  // The app's own words are quoted as its words, never run on after "this is for:".
  assert.equal(approvalPurpose(app, "Plan meals.", code), "Practice Reader says: “Plan meals.”");
  // Quoted exactly: its own punctuation stays, and none is added.
  assert.equal(approvalPurpose(app, "Help me plan meals?", null), "Practice Reader says: “Help me plan meals?”");
  assert.equal(approvalPurpose(app, "  Plan meals  ", null), "Practice Reader says: “Plan meals”");
  // A description that is itself a known code reads as the code does.
  assert.equal(approvalPurpose(app, code, null), "Practice Reader says it wants your data to personalize what it shows you.");
  // The withdrawn training code is ordinary access: the claim shows, and so does what it does not allow.
  const training = "https://pdpp.dev/purpose/ai_training";
  assert.equal(approvalPurpose(app, "Suggest recipes.", training), "Practice Reader says: “Suggest recipes.” Allowing this does not give it permission to train AI models on your data.");
  assert.equal(approvalPurpose(app, null, training), "Practice Reader says it wants your data to train an AI model. Allowing this does not give it permission to train AI models on your data.");
  assert.equal(approvalPurpose(app, null, "unknown"), "");
  assert.equal(approvalPurpose(app, null, "https://pdpp.dev/purpose/unknown"), "");
  assert.equal(approvalPurpose(app, "https://example.test/purpose"), "");
  assert.equal(approvalPurpose(app, "example.test/purpose"), "");
  assert.equal(approvalPurpose(app, "", ""), "");
});

test("account labels prefer sign-in, then saved name, then a number", async () => {
  const { connectionAccountLabels } = await import("@pdpp/display");
  const service = "steam";
  const addedAt = "2026-03-03T12:00:00Z";
  const labels = connectionAccountLabels([
    { id: "one", service, addedAt, displayName: "Work", accountIdentity: "practice@example.test" },
    { id: "two", service, addedAt, displayName: "Work" },
    { id: "three", service, addedAt, displayName: "Steam" },
    { id: "cin_to_hide1234", service, displayName: "hide1234" },
    { id: "cin_legacy5678", service: "mail", displayName: "Account · gacy5678" },
  ]);
  assert.deepEqual([...labels.values()], ["practice@example.test", "Work", "Account 1", "Account 2", ""]);
});

test("a service with one connection needs no label and two anonymous connections get numbers", async () => {
  const { connectionAccountLabels } = await import("@pdpp/display");
  const one = connectionAccountLabels([{ id: "only", service: "spotify", addedAt: "2026-12-09T10:00:00Z", displayName: null }]);
  assert.equal(one.get("only"), "", "a single connection says nothing about when it was added");
  const two = connectionAccountLabels([
    { id: "a", service: "spotify", addedAt: "2026-12-09T10:00:00Z", displayName: null },
    { id: "b", service: "spotify", addedAt: "2026-12-08T10:00:00Z", displayName: null },
  ]);
  assert.deepEqual([...two.values()], ["Account 2", "Account 1"]);
  const other = connectionAccountLabels([
    { id: "a", service: "spotify", addedAt: "2026-12-09T10:00:00Z", displayName: null },
    { id: "g", service: "github", addedAt: "2026-12-09T10:00:00Z", displayName: null },
  ]);
  assert.deepEqual([...other.values()], ["", ""], "each service is counted on its own");
  // A recovered archive is saved records, not another account, so one live connection beside it still needs no number.
  const withArchive = connectionAccountLabels([
    { id: "live", service: "spotify", addedAt: "2026-12-09T10:00:00Z", displayName: null },
    { id: "kept", service: "spotify", addedAt: "2026-12-01T10:00:00Z", displayName: null, archived: true },
  ]);
  assert.equal(withArchive.get("live"), "", "an archive beside one live connection does not make it need a number");
  assert.equal(withArchive.get("kept"), "", "the archive is named by what it stated, not by a date");
  const twoWithArchive = connectionAccountLabels([
    { id: "a", service: "spotify", addedAt: "2026-12-09T10:00:00Z", displayName: null },
    { id: "b", service: "spotify", addedAt: "2026-12-08T10:00:00Z", displayName: null },
    { id: "kept", service: "spotify", addedAt: "2026-12-01T10:00:00Z", displayName: null, archived: true },
  ]);
  assert.deepEqual([twoWithArchive.get("a"), twoWithArchive.get("b")], ["Account 2", "Account 1"]);
});

test("same-name accounts get stable numbers from the complete account inventory", async () => {
  const { connectionAccountLabels } = await import("@pdpp/display");
  const first = { id: "cin_first1234", service: "steam", displayName: "Personal" };
  const second = { ...first, id: "cin_second5678" };
  const third = { ...first, id: "cin_third9012" };
  for (const accounts of [[second, first], [third, second, first]]) {
    const labels = connectionAccountLabels(accounts);
    assert.equal(labels.get(first.id), "Personal · Account 1");
    assert.equal(labels.get(second.id), "Personal · Account 2");
    if (accounts.length === 3) assert.equal(labels.get(third.id), "Personal · Account 3");
    assert.deepEqual(labels, connectionAccountLabels([...accounts].reverse()));
    for (const account of accounts) assert.ok(!labels.get(account.id)?.includes(account.id.slice(-8)));
  }
});

test("duplicate labels are numbered by added or first-seen time before id", async () => {
  const { connectionAccountLabels } = await import("@pdpp/display");
  const service = "notebook";
  const displayName = "Work";
  const labels = connectionAccountLabels([
    { id: "earliest-id", service, displayName, addedAt: "2026-03-04T12:00:00Z" },
    { id: "latest-id", service, displayName, firstSeenAt: "2026-03-03T12:00:00Z" },
    { id: "middle-id", service, displayName },
  ]);
  assert.equal(labels.get("latest-id"), "Work · Account 1");
  assert.equal(labels.get("earliest-id"), "Work · Account 2");
  assert.equal(labels.get("middle-id"), "Work · Account 3");
});

test("History account names stay distinct across UTC midnight and on the same local day", async () => {
  const { connectionPresentationNames } = await import("@pdpp/display");
  const rows = [
    { connection_id: "a", connector_id: "gmail", connector_display_name: "Gmail", connection_added_at: "2026-01-02T03:00:00Z" },
    { connection_id: "b", connector_id: "gmail", connector_display_name: "Gmail", connection_added_at: "2026-01-03T03:00:00Z" },
    { connection_id: "c", connector_id: "gmail", connector_display_name: "Gmail", connection_added_at: "2026-01-02T23:00:00Z" },
  ];
  const names = connectionPresentationNames(rows);
  assert.deepEqual([...names.values()].map(name => name.line), ["Gmail · Account 1", "Gmail · Account 3", "Gmail · Account 2"]);
  assert.deepEqual(connectionPresentationNames([...rows].reverse()), names);
});

test("a request for one-time access says so, and an ongoing one adds nothing to its end date", async () => {
  const { approvalAccessMode, approvalOneTimeAccess } = await import("@pdpp/display");
  assert.equal(approvalAccessMode("single_use"), approvalOneTimeAccess);
  assert.equal(approvalAccessMode("continuous"), "");
  assert.equal(approvalAccessMode(undefined), "");
});
