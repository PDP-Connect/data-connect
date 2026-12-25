# One grammar for every page (2026-11-28, lead)

`DIRECTION.md` chose the look (near-colourless, the colour belongs to the person's data, rows not
boxes, type does the work). It was applied to Home, Data sources and one source. The owner's verdict:
"a lot of design intention was never applied to various parts of the product outside of a handful of the
main ones", "many collapsed Details which felt lazy", "a bit lacking in identity but if the whole product
consistently applied it at its best it could be shippable". This file is the part that was missing: the
few shapes every page is made of, so intention is applied once and every page inherits it.

## The grammar

### 1. Four page kinds. Every page is exactly one.
| Kind | For | Shape |
|---|---|---|
| **List** | Home, Data sources, Apps, Explore, Schedules, Sync history, Activity, Tokens, Webhooks, Collectors, Updates, Settings itself | Head. Optional one-line summary. Groups of rows. At most one button in the head (the "add"). |
| **Thing** | one source, one app, one record, one sync, one token | Head with the thing's mark and name. State line with its one action. Then groups of rows: what it holds, who can read it, schedule, history, manage. No paragraphs between buttons. |
| **Task** | add a source, every setup step, connect an app, approve a request, remote access setup, give a script full access, pairing | Head says the task. Numbered or single step. The facts the person needs to decide are on the page, never folded. One filled button, last. |
| **Check** | Server, a failed sync, any "what went wrong" | Head. One sentence verdict. Rows, each: what was checked, what was found, and (only if not fine) what to do, as the row's action. |

One component per kind (`ListPage`, `ThingPage`, `TaskPage`, `CheckPage`) owns the head, margins,
spacing between groups and the foot ("Technical details"). A page file supplies content only. Margins:
16px phone, never per page.

### 2. One head
Breadcrumb line only when the page is not in the menu (13px, third text). Title 23px/600 on a phone.
Optional intro: one sentence, 15px, second text. No rule under the head; the first group's label and
space separate it. A Thing's head carries its mark (40px) left of the name.

### 3. One row
`[mark 32px]? name (15px/500) / one second line (13px, second text) … [trailing]`
- Trailing is exactly one of: a time (13px, tabular), a chevron (the row is a link), one small outlined
  button (the row has one action), a switch.
- 56px minimum height, hairline between rows, no hairline above the first or under the last, the whole
  row is the press target when it is a link.
- Every list of records, sources, apps, or other entities uses it. Prose bullets and instructions can use ordinary lists.
  Mark an ordinary list of mapped sentences with `data-prose`. Rows that today carry buttons underneath (Schedules: Change, Pause)
  become: row links to the thing's schedule; "Pause" is the trailing button.
- A group of rows has a label (13px/500, second text, sentence case) and 32px above it.

### 4. Actions on a Thing are rows, not paragraph-and-button pairs
"Manage" on a source becomes a group of rows: **Rename** / "The name shown in DataConnect"; **Add
another Venmo account** / "This one stays as it is"; **Copy everything again** / "Starts over. Your
records and sign-in are kept while it runs." Each with a chevron or opening its confirm. "Remove" is its
own group, last, two rows, the destructive one in the danger colour with its consequence as the second
line. Same on an app's page and a token's page.

### 5. Two button sizes, one width rule
- **Regular**: 36px high, 14px/500, 14px side padding. **Large**: 44px, 15px/600, for the single filled
  button of a Task page and the action of a "needs you" row. Nothing else.
- Width is the label's, always. A button is full width only as the single filled button at the foot of a
  Task page on a phone.
- One filled button per page (DIRECTION already says so); it is never smaller than an outlined button
  on the same page.
- Chips (filters): 32px, one height. Copyable values: one `CopyField` (value in tabular type, a small
  "Copy" inside the field at the right), not a box with a full-width button.

### 6. One way to say state
A 8px dot before the words, and the words: attention (orange dot, orange words: needs you), accent
(blue: happening now), danger (red: only for a failure that lost something, and removal), none (plain).
No typed "!", no bordered warning box. When a whole page is blocked on one thing (Connect an app without
remote access), it is the first row group "Before you start" with that one row and its action, not a
box.

### 7. Nothing that matters is folded
"Details" folds are allowed only for what a person never needs to act (ids, raw answers); those live
behind "Technical details" at the foot. A request shown for review carries, above Allow: who is asking
and whether DataConnect could confirm who they are; each source and the types of data, as rows with the
source's mark; for how long. Then Allow (filled, large) and Don't allow (outlined, large).

The page where the person picks what an app may read (`/consent`) is a Task page in its own two columns
from 960px: on the left, staying in view, who is asking and "After you allow"; on the right, one row per
data source (tick, mark, name and account, the types it holds, "5 types"), under one line with the count
and "Select all" / "Clear". Below 960px it is one column: who is asking, the list, "After you allow".
The document scrolls; only the foot stays (while it takes at most a third of the window): "34 data
sources until [Mar 24, 2027]", the date being the length control, then Don't allow and Allow. What a
person decides on is on the page; a source's types, their limits and "More about your data" open in place,
and nothing that opens loses a tick. Pressing Allow is the person's confirmation: the page has no separate
box to tick for it.

### 8. Empty is a designed state
An empty List shows the group label, then one muted row-height line saying what will appear here, then
the add action as a row ("+ Give a script full access"), in the place the first row will take. No floating
sentence, no rule above nothing. A page that cannot do its job yet (Remote access with the background
service stopped) is a Check page: verdict, the one thing to do, and the true cause.

### 9. Icons
Line icons from the set already bundled, 16px, third text colour. No emoji anywhere. The menu button on a
phone is an icon with a 44px press area and no border.

## Rules

Use the shared home when a screen needs one of these words, values, or controls. The source rule keeps new copies from appearing elsewhere. A row with status `pending` names a rule or home that lands in a separate change; a pending row may give the home as `to be chosen`; every other row names one existing repo path. The other statuses are checked by `src/app/scan-rules/written-rules.invariants.test.ts`.

| Rule ID | What it forbids | One home | Scan rule | Status |
| --- | --- | --- | --- | --- |
| `rel-time` | Writing a separate relative-time phrase. | `reference-implementation/vendor/display/src/time/relative-time.ts` | `apps/console/src/app/scan-rules/rel-time.rule.ts` | pending |
| `dates` | Formatting a human-facing date outside the date helper or passing a locally parsed Date to it. The scan follows local initializers and direct calls. A parse inside another helper needs review. | `reference-implementation/vendor/display/src/time/date-words.ts` | `apps/console/src/app/scan-rules/dates.rule.ts` | pending |
| `counts` | Writing number grouping, singular and plural counts, or lists by hand. | `reference-implementation/vendor/display/src/text/plain-words.ts` | `apps/console/src/app/scan-rules/counts.rule.ts` | pending |
| `total-records` | Reading the raw record total outside the helper that knows when it is authoritative. | `reference-implementation/vendor/operator-ui/src/lib/total-records-label.ts` | `apps/console/src/app/scan-rules/total-records.rule.ts` | pending |
| `typographic-apostrophes` | Writing an apostrophe or a quotation in a sentence with the keyboard’s `'` or `"`: a sentence a person reads uses ’ and “ ”. | to be chosen | `apps/console/src/app/scan-rules/typographic-apostrophes.rule.ts` | pending |
| `needs-you` | Writing a separate version of “Needs you”. | `reference-implementation/vendor/display/src/identity/standing-words.ts` | `apps/console/src/app/scan-rules/needs-you.rule.ts` | pending |
| `records-kept` | Writing a separate promise that records are kept. | `reference-implementation/vendor/display/src/identity/standing-words.ts` | `apps/console/src/app/scan-rules/records-kept.rule.ts` | pending |
| `status-sets` | Keeping a separate set of sync states or their meanings. | `reference-implementation/vendor/display/src/source/run-status.ts` | `apps/console/src/app/scan-rules/status-sets.rule.ts` | pending |
| `pill-code` | Choosing a status-pill code outside the rendered verdict. | `reference-implementation/runtime/rendered-verdict.ts` | `apps/console/src/app/scan-rules/pill-code.rule.ts` | pending |
| `dup-sentences` | Repeating the same standing sentence in different surfaces. Each sentence gets one words file. | to be chosen | `apps/console/src/app/scan-rules/dup-sentences.rule.ts` | pending |
| `notice` | Building a one-off notice instead of using the shared notice. | `apps/console/src/app/(console)/components/notice.tsx` | `apps/console/src/app/scan-rules/notice.rule.ts` | pending |
| `status-badge` | Building a one-off status badge instead of using the shared badge. | `reference-implementation/vendor/brand-react/src/status-badge.tsx` | `apps/console/src/app/scan-rules/status-badge.rule.ts` | pending |
| `dialog` | Building a one-off dialog instead of using the shared dialog. | `reference-implementation/vendor/brand-react/src/dialog.tsx` | `apps/console/src/app/scan-rules/dialog.rule.ts` | pending |
| `raw-controls` | Using raw controls where the console already has a shared control. | `apps/console/src/app/(console)/components/` | `apps/console/src/app/scan-rules/raw-controls.rule.ts` | pending |
| `z-index` | Setting layer order outside the brand design-variable files. | `reference-implementation/vendor/brand/styles/tokens/primitive.css` | `apps/console/src/app/scan-rules/z-index.rule.ts` | pending |
| `breakpoints` | Adding one-off breakpoints outside the brand design-variable files. | `reference-implementation/vendor/brand/styles/tokens/breakpoints.json` | `apps/console/src/app/scan-rules/breakpoints.rule.ts` | pending |
| `vendor-tokens` | Writing app styling values that belong in the brand design-variable files. | `apps/console/src/styles/ink-carbon.css` | `apps/console/src/app/scan-rules/vendor-tokens.rule.ts` | pending |
| `connector-names` | Branching on a connector name in app or display code. | the connector's manifest (no data file, no alias list) | `apps/console/src/app/scan-rules/connector-names.rule.ts` | pending |
| `not-copied` | Writing a separate message for a copy that did not happen. A failed copy to the clipboard is a different thing and is exempt. | `apps/console/src/app/(console)/lib/not-copied-words.ts` | `apps/console/src/app/scan-rules/not-copied.rule.ts` | pending |
| `singular-sender` | Use the sender name when supplied, otherwise the email address; never an opaque id. | `reference-implementation/vendor/display/src/identity/sender-label.ts` | `apps/console/src/app/scan-rules/singular-sender.rule.ts` | pending |
| `page-spacing` | Setting margins, padding, gaps or auto margins on a page instead of letting the page shapes space it. A layout list: it shrinks when an area move rewrites a file. | `apps/console/src/app/(console)/components/page-kinds.tsx` | `apps/console/src/app/scan-rules/page-spacing.rule.ts` | enforced |
| `page-font-size` | Sizing type on a page (a size utility or a legacy type class) instead of using the page shapes' type. A layout list: it shrinks when an area move rewrites a file. | `apps/console/src/app/(console)/components/page-kinds.tsx` | `apps/console/src/app/scan-rules/page-font-size.rule.ts` | enforced |
| `page-list-row` | Drawing a structured list without Row: a divided list, a table, or a raw entity list item. Prose lists are fine. A layout list: it shrinks when an area move rewrites a file. | `apps/console/src/app/(console)/components/row.tsx` | `apps/console/src/app/scan-rules/page-list-row.rule.ts` | enforced |
| `page-fold` | Folding content in a native disclosure outside a technical page. A layout list: it shrinks when an area move rewrites a file. | `apps/console/src/app/(console)/components/technical-details-link.tsx` | `apps/console/src/app/scan-rules/page-fold.rule.ts` | enforced |
| `page-filled-buttons` | Showing more than one filled button on the page or any popup (§5). Each screen's excess counts separately. A layout list: it shrinks when an area move rewrites a file. | `apps/console/src/app/(console)/components/page-kinds.tsx` | `apps/console/src/app/scan-rules/page-filled-buttons.rule.ts` | enforced |

The five `page-*` rows are layout lists (`ratchet: "shrink-only"`). Their lists in `src/app/scan-allowlists/page-*` hold the files and pages that break them today, each with a count that can go down and never up; a new file or a new break in a listed file fails. Use the shared shapes when rewriting a listed file. `node apps/console/scripts/seed-scan-allowlists.ts --write` only lowers counts or removes entries. If a rewritten file still breaks a rule, its entry stays. These lists sit outside the close-out that every other list reaches empty.

## Wording rulings (2026-12-08)

1. Relative time: one style from the one helper, in the person's language: "just now" under a minute, "5 minutes ago", "2 hours ago", "yesterday", "3 days ago"; a date from 7 days. No "5m", "5 min", "2 hr". The helper returns the phrase only; a caller adds "Updated" or "Last synced".
2. Missing time or date: "Time not available".
3. Lists: the person's language through one joiner ("a, b, and c" in US English).
4. Number grouping: the person's language, one helper, same mechanism as the date helper so server and browser agree. Server-written text (push titles, server-drawn pages) uses the request's language when known, else US English.
5. Dates on approval pages: the one date helper ("Dec 1, 2026" in US English).
6. "Needs you" everywhere, including Settings and push titles. One kept-promise sentence: "Your records are kept." With a list: "Your records, schedule, and sign-in are kept." "Your records stay" goes.
7. Sender, one rule everywhere: the name when there is one, else the email address; never an opaque id.
8. Type sizes snap to the nearest rung.
9. Breakpoints merge to one named set; a layout may switch 1px earlier or later.
10. A failing contrast pair: move the text colour the smallest step that passes; before/after to the lead.
11. Connector names: DataConnect knows nothing about specific connectors. No branch, alias list, map or data file about a specific connector anywhere in console, display or server code. Special cases are deleted, never relocated. What a connector needs said comes from its manifest; if the manifest does not say it, the app shows the generic form and the connector adds it to its manifest. The zero-connector-knowledge test has no exemption.
12. The record list under a source (`data-sources/.../[stream]`) is a page for the person: dates through the helper, not ISO.
