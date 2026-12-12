# How the app pictures were made

Date: 2026-12-12. The pictures are three pages of the app (Today, Explore, Data sources) on the practice scene `site-person`: Sam Reyes, the site's one example person, with 9 invented data sources (Amazon, Apple Contacts, ChatGPT, Gmail, GroupMe, Jellyfin, Reddit, Steam, YNAB) and about 2,100 records. No real person's data.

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
printf '{ "scene": "site-person", "app_commit": "%s", "taken": "%s" }\n' "$(git rev-parse HEAD)" "$(date +%F)" > shots.json
```

Take `app_commit` before you commit the pictures, with the scene already committed; the files are 2400x1500.

`shots.json` says which commit of the app the pictures show; `src/app/shots.test.ts` fails when that commit is not in the branch's history or a picture the page shows is missing.

Look at all six before you commit them: every data source "Synced", no error or warning banner, no source named "Needs you", no placeholder name, dates near Friday 2026-11-20.

Known gaps:
- The scene also declares the Apps and Activity pages, which are not shown. Activity is checked at `/activity?days=7`, because its first page holds only today's approvals and the reads are on the days before.
- Today lists only what happened on the scene day, Maya's group message of 1:42 pm first. Records with no date of their own (a film library, a Steam profile, contacts) are placed by when they arrived, which the scene sets to three weeks earlier (the nine sources are added 21 days before the scene day, then each syncs once on it). YNAB rows are titled "Checking" with the bank's place as second line, not the payee: the app's own row text.
- Explore's list of data sources cuts the Gmail row to "Gmail · sam.reyes@exa…": the app shortens a long account name there.
- The lower left corner reads "Sam Reyes": the scene saves the one person's name the way Settings, Your name does. Without that step it reads "Account" (letter A), the app's name for an owner with none.
- Today's "Apps that can read your data" lists Claude, ChatGPT and Codex only. The scene registers the apps through the owner's session, which would make Home count their tokens as "4 scripts or tools can read everything"; a scene step takes that mark off the three registrations.

`../share.png` (1200x630) is the page's own opening, taken with the page running: headline over the stage, with the paragraph, buttons and bar links hidden.
