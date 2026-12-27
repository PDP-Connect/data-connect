# How the app pictures were made

This note is not published: it lives in `apps/site/notes/`, outside `public/`, and a test fails if any `.md` file reaches the build's `out` folder. The commands below are run from `apps/site/public/shots/` (file names without a folder are in it; `../share.png` is `apps/site/public/share.png`).

The twelve pictures are retaken and the site is rebuilt and deployed by `.github/workflows/site-follow.yml`, with no person in the loop: when a change that can change the pictured pages lands on the branch the site follows, it shoots scene `site-person`, checks the twelve pictures are sane (`e2e/scenes/site-drift.ts check`), converts them, records `shots.json` and `drift-baseline.json`, reads the gate that is live now, builds for that gate, runs the site tests and deploys re-setting exactly that gate. Nothing is committed back; the retaken pictures and records are the run's `site-live-pictures` artifact, to copy into the repo when wanted.

- Switch the followed branch with the repository variable `SITE_FOLLOWS` (`integration` while the site previews the next release, `main` after; `integration` when unset).
- Each desktop release starts it too, once its signed Mac files are there and it is Latest (`scripts/publish-signed-macos.mjs`). That run deploys, like one started by a push. Between releases the page reads the published connector catalog and the newest release itself.
- Run it by hand from the Actions tab: a manual run defaults to a dry run (input `dry_run`), taking the gate from the `gate` input, needing no credential, and uploading the built site as the `site-dry-run` artifact instead of deploying.
- A real deploy needs the repository secret `CLOUDFLARE_API_TOKEN`. Any failure before deploy leaves the live site as it was.

The hand procedure below is the manual fallback.

Date: 2026-12-15 (all twelve, retaken together after the app's fixes to these three pages; first taken 2026-12-12 and 2026-12-14). The pictures are three pages of the app (Home, Explore, Data sources), each in light and dark, once for a laptop (`today-light.webp`) and once for a phone (`today-phone-light.webp`), on the practice scene `site-person`: Sam Reyes, the site's one example person, with 9 invented data sources (Amazon, Apple Contacts, ChatGPT, Gmail, GroupMe, Jellyfin, Reddit, Steam, YNAB) and about 2,100 records. No real person's data.


Start from a checkout with the scene committed and nothing else changed, in the repository root. Run one build at a time: a package build deletes a `dist` folder other suites read. The scene starts its own stack on ports 18700-18749 and its own data directory under `TEST_TMPDIR`; it opens no other instance and no browser profile of yours.

```sh
export TEST_TMPDIR=~/.tmp/dc-scenes-scratch        # the stack's data directory goes here, never /tmp
# If there is no Chromium under ~/.cache/ms-playwright, point the scene at one: export SCENE_CHROMIUM=/usr/bin/google-chrome
pnpm --dir e2e run -s scenes doctor --build
pnpm --dir e2e run -s scenes shoot --scene site-person --size desktop --theme light,dark --device-scale 2 --out <dir>
```

`shoot` plays the scene (nine data sources, three app approvals and their reads), then checks each page against what the scene says it shows (`pages` in `e2e/scenes/scenes/site-person.ts`) and writes the pictures. It must exit 0, with no failures listed. It writes 2880x1800 pictures (1440x900 at scale 2).

```sh
for t in light dark; do
  magick <dir>/shots/site-person--01-home--desktop-$t.png    -resize 2400x -quality 86 -define webp:method=6 today-$t.webp
  magick <dir>/shots/site-person--03-explore--desktop-$t.png -resize 2400x -quality 86 -define webp:method=6 explore-$t.webp
  magick <dir>/shots/site-person--02-sources--desktop-$t.png -resize 2400x -quality 86 -define webp:method=6 sources-$t.webp
done
# Last: record the scene and the app commit the pictures show (the commit that holds the scene, in full).
node -e 'const f="shots.json",r=JSON.parse(require("fs").readFileSync(f,"utf8"));r.scene="site-person";r.app_commit=process.argv[1];r.taken=process.argv[2];require("fs").writeFileSync(f,JSON.stringify(r,null,2)+"\n")' "$(git rev-parse HEAD)" "$(date +%F)"   # keeps the "share" entry
```

Take `app_commit` before you commit the pictures, with the scene already committed; the files are 2400x1500.

### The phone pictures

The same scene at the phone size the tool names (`phone`: a 390x844 window; at device scale 2 the files are 780x1688). The page shows them below 560px wide, in a plain frame at no more than 390px wide, so the words in them are the size they are in the app. Take them in the same checkout and with the same environment as above (nothing else running; one build at a time):

```sh
pnpm --dir e2e run -s scenes shoot --scene site-person --size phone --theme light,dark --device-scale 2 --out <dir>
for t in light dark; do
  magick <dir>/shots/site-person--01-home--phone-$t.png    -quality 86 -define webp:method=6 today-phone-$t.webp
  magick <dir>/shots/site-person--03-explore--phone-$t.png -quality 86 -define webp:method=6 explore-phone-$t.webp
  magick <dir>/shots/site-person--02-sources--phone-$t.png -quality 86 -define webp:method=6 sources-phone-$t.webp
done
```

Use the pictures named `…--phone-<theme>.png` (the window as the phone shows it), not the `--full.png` ones (the whole page). Do not resize them: the page relies on 780x1688. `shots.json` records them in `phone` (window size, scale and the day); `app_commit` is the commit for all twelve, so retake the laptop and the phone pictures together when the app or the scene moves. The phone Today page shows "At least 7 new records today." and each record with its time under its words, the Explore page its search box and the same day's rows, and Data sources "Synced" with "Last synced just now" under each source it lists (ChatGPT first, under "You sync these yourself"; the window ends partway down the list).

`shots.json` says which commit of the app the pictures show; `src/app/shots.test.ts` fails when that commit is not in the branch's history or a picture the page shows is missing.

Look at all twelve before you commit them: on Home each data source says "Last synced just now" and, on a phone, a record's time sits under its words; on Data sources every row gives its age once under "Last synced" (on a phone, "Last synced just now") and no row says "Synced"; on Explore the list of data sources has "Exclude" at the end of each row; no error or warning banner, no source named "Needs you", no placeholder name, dates near Friday 2026-11-20.

Known gaps:
- The scene also declares the Apps and Activity pages, which are not shown. Activity is checked at `/activity?days=7`, because its first page holds only today's approvals and the reads are on the days before.
- Home lists only what happened on the scene day, Maya's group message of 1:42 pm first. Records with no date of their own (a film library, a Steam profile, contacts) are placed by when they arrived, which the scene sets to three weeks earlier (the nine sources are added 21 days before the scene day, then each syncs once on it). YNAB rows are titled "Checking" with the bank's place as second line, not the payee: the app's own row text.
- Explore's list of data sources cuts the Gmail row to "Gmail · sam.reyes@exa…": the app shortens a long account name there.
- The lower left corner reads "Sam Reyes": the scene saves the one person's name the way Settings, Your name does. Without that step it reads "Account" (letter A), the app's name for an owner with none.
- Home's "Apps that can read your data" lists Claude, ChatGPT and Codex only. The scene registers the apps through the owner's session, which would make Home count their tokens as "4 scripts or tools have full access"; a scene step takes that mark off the three registrations.

### The words and signature of each picture (`drift-baseline.json`)

`drift-baseline.json` holds, for each of the twelve pictures, the words the page showed (times, ages, dates and ids replaced by a mark) and a 48 by 96 grey signature of the picture, from the same run as the pictures. Keys are `site-person/<page>/<device>/<theme>`, for example `site-person/01-home/phone/dark`. The page does not read it. It is there so that the app's picture run can compare what it draws for this scene with what the site shows, and name the page that changed; that check is `e2e/scenes/site-drift.ts`. Write the file again at every retake with its `write` command over one folder that holds both sizes' files (it defaults to this `drift-baseline.json`); site-follow.yml does this on every run.

## The picture a pasted link shows (`../share.png`)

`../share.png` (1200x630, light theme) is the page's own opening, taken with the page running: the bar's name at the top left, the headline, and the stage's top (the card's first lines and the marks that fit), the rest below the edge. Take it from an ordinary build (the public site is built from the published catalog, so the picture must show the marks that catalog gives the opening), served by any static server from the build's `out` folder:

- Build without `SITE_PINNED_CATALOG`; a package build deletes a `dist` folder other suites read, so run one build at a time.
- Open the page in Chrome at viewport 1200x630, device scale 1, colour scheme light, with `localStorage["site-theme"]="light"` set before the page paints; wait for the network to go quiet and 2.5 seconds more, so the first card has settled.
- Hide, with a style tag in the capture script only (the page itself is unchanged): `.site-open__lede, .site-open__acts, .site-open__note, .site-open__star, .site-bar__links, .site-bar__acts { display: none !important; }`. That leaves out the paragraph, the buttons and the bar's links and buttons.
- Take one screenshot of the viewport. Look at it: no paragraph or button, the first card is "Dinner with Maya at 7...", the marks are the opening's thirty, nothing is cut off mid-letter in the headline.
- Record it in `shots.json`: `share.offered` is the ids of the opening's marks (the thirty; `stageServices` over the built catalog's tiers, the same ids the page draws), `share.taken` is the date. Not every mark fits in the frame; the record is of the page the picture was taken from. `src/app/shots.test.ts` fails when that set is neither the opening's marks for `public/catalog.json` nor for `pinned/catalog.json`, so retake the picture when either file moves on.
