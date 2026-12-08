# How the app pictures were made

Date: 2026-12-08. `app-light.webp` and `app-dark.webp` are the app's Home page on the practice scene `large-account` (example records, no real person).

```sh
npm --prefix e2e run -s scenes -- shoot --scene large-account --size desktop --theme light,dark --device-scale 2 --out <dir>
magick <dir>/large-account/shots/large-account--01-home--desktop-light.png -resize 2400x -quality 86 -define webp:method=6 app-light.webp
magick <dir>/large-account/shots/large-account--01-home--desktop-dark.png -resize 2400x -quality 86 -define webp:method=6 app-dark.webp
```

Known gap: `shoot` ignores `--device-scale` at desktop size, so these were taken with a preload that forces the scale. Fix that before this runs in CI.
