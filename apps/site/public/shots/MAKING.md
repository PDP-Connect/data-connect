# How the app pictures were made

Date: 2026-12-08. The pictures are three pages of the app (Today, Explore, Data sources) on the practice scene `site-person`: Sam Reyes, the site's one example person, with 14 invented sources. No real person's data.

```sh
npm --prefix e2e run -s scenes -- doctor --build
npm --prefix e2e run -s scenes -- shoot --scene site-person --size desktop --theme light,dark --device-scale 2 --out <dir>
for t in light dark; do
  magick <dir>/shots/site-person--01-home--desktop-$t.png    -resize 2400x -quality 86 -define webp:method=6 today-$t.webp
  magick <dir>/shots/site-person--03-explore--desktop-$t.png -resize 2400x -quality 86 -define webp:method=6 explore-$t.webp
  magick <dir>/shots/site-person--02-sources--desktop-$t.png -resize 2400x -quality 86 -define webp:method=6 sources-$t.webp
done
# Last: record the scene and the app commit the pictures show (the commit that holds the scene, in full).
printf '{ "scene": "site-person", "app_commit": "%s", "taken": "%s" }\n' "$(git rev-parse HEAD)" "$(date +%F)" > shots.json
```

`shots.json` says which commit of the app the pictures show; `src/app/shots.test.ts` fails when that commit is not in the branch's history or a picture the page shows is missing.

Known gaps:
- `shoot` ignores `--device-scale` at desktop size until PR #1379 lands; these were taken with a preload that forces the scale.
- The scene also declares the Apps and Activity pages, but they are not shown: Apps marks scene-made apps "not confirmed", and Activity lists the approvals without the reads. The shoot exits with an error on Activity for that reason; the pictures are still written.
- GitHub shows the account name "scene-account" and Netflix shows "Netflix Export".

`../share.png` (1200x630) is the page's own opening, taken with the page running: headline over the stage, with the paragraph, buttons and bar links hidden.
