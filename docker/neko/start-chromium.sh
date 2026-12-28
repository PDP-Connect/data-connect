#!/bin/sh
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0

#
# Launch the browser that n.eko streams to the user. The reference-side
# adapter (server/streaming/neko-adapter.js) attaches to it via
# `patchright.chromium.connectOverCDP("http://neko:9223")`, which is what
# delivers driver-side stealth (no Runtime.enable, Route-based init-script
# injection, lazy isolated worlds, closed-shadow-root traversal).
#
# We get THREE layers of stealth:
#
#   (1) Binary layer  — the binary itself is Patchright's bundled Chromium,
#       baked into this image by the Dockerfile (PLAYWRIGHT_BROWSERS_PATH
#       points at /opt/patchright-browsers). Patchright maintainers ship
#       C-level patches in the upstream build at this revision.
#
#   (2) Launch-arg layer — the flag set below mirrors
#       `chromiumSwitches` in `patchright-core/lib/coreBundle.js` line by
#       line, plus the per-launch additions from `chromium.js:265-313`,
#       with `--remote-debugging-port` swapped for `--remote-debugging-pipe`
#       so we can attach over TCP from a sibling container. See
#       docs/patchright-integration-spec.md §1 for the source citations.
#
#   (3) Driver layer — owned by Patchright in the reference container.
#       NEVER add CDP commands that bypass it (Runtime.enable, Console.enable,
#       Page.addScriptToEvaluateOnNewDocument, parallel Puppeteer sessions,
#       etc.). See docs/patchright-integration-spec.md §8 for the full
#       anti-pattern list.
#
# What this script DOES own (environmental, outside Patchright's scope):
#   - The X display + openbox window class (n.eko contract).
#   - The user-data-dir; managed Chrome policy restores the prior session so
#     session-cookie auth survives container restarts.
#   - Window size matching NEKO_DESKTOP_SCREEN to avoid a torn viewport.
#   - The --remote-debugging-port endpoint that connectOverCDP attaches to.

PROXY_FLAGS=""
if [ -n "${FORWARD_PROXY_PORT:-}" ]; then
  PROXY_FLAGS="--proxy-server=http://127.0.0.1:${FORWARD_PROXY_PORT}"
fi

# Match the active n.eko startup screen. A watcher below keeps Chromium aligned
# when n.eko changes the XRandR mode after the stream attaches.
SCREEN="${NEKO_DESKTOP_SCREEN:-1440x900@30}"
# Accept WIDTHxHEIGHT (positive integers) with an optional, possibly empty,
# @RATE; anything else falls back to the default size.
if printf '%s\n' "${SCREEN}" | grep -Eq '^[1-9][0-9]*x[1-9][0-9]*(@[0-9]*)?$'; then
  SCREEN_WIDTH="${SCREEN%%x*}"
  SCREEN_HEIGHT="${SCREEN#*x}"
  SCREEN_HEIGHT="${SCREEN_HEIGHT%%@*}"
else
  SCREEN_WIDTH=1440
  SCREEN_HEIGHT=900
fi
WIDTH="${SCREEN_WIDTH}"
HEIGHT="${SCREEN_HEIGHT}"

# Binary selection in priority order:
#   1. Patchright's bundled Chromium (what we want).
#   2. Google Chrome stable (real branded build; fallback).
#   3. System chromium (last resort so the image still boots).
PATCHRIGHT_CHROMIUM="${PDPP_PATCHRIGHT_CHROMIUM_BIN:-}"
if [ -z "${PATCHRIGHT_CHROMIUM}" ]; then
  for cand in /opt/patchright-browsers/chromium-*/chrome-linux64/chrome \
              /opt/patchright-browsers/chromium-*/chrome-linux/chrome; do
    if [ -x "${cand}" ]; then
      PATCHRIGHT_CHROMIUM="${cand}"
      break
    fi
  done
fi

if [ -n "${PATCHRIGHT_CHROMIUM}" ] && [ -x "${PATCHRIGHT_CHROMIUM}" ]; then
  CHROME_BIN="${PATCHRIGHT_CHROMIUM}"
elif [ -x /usr/bin/google-chrome-stable ]; then
  CHROME_BIN="/usr/bin/google-chrome-stable"
elif [ -x /usr/bin/google-chrome ]; then
  CHROME_BIN="/usr/bin/google-chrome"
else
  CHROME_BIN="/usr/bin/chromium"
fi

# The base disabled-features list mirrors `disabledFeatures` in patchright-core
# 1.66.1, without its Windows and Edge entries. Compare it on every Patchright
# upgrade. AutomationControlled is deliberately absent from
# --disable-features — it's disabled via --disable-blink-features below, which
# flips the runtime feature gate without leaving the variation-trial
# fingerprint that --disable-features would.
PATCHRIGHT_DISABLED_FEATURES="AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,PaintHolding,SuppressFullscreenFromUnfocusedView,AvoidCorsURLLoaderRestartOnRedirect,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch"

# Match the local headed launcher workaround for microsoft/playwright#40158:
# headed Chrome's download bubble can race CDP download interception. This is
# environmental launch parity with browser-launch.ts, not a connector-specific
# Chase workaround.
DOWNLOAD_DISABLED_FEATURES="DownloadBubble,DownloadBubbleV2,DownloadBubbleV3"
DISABLED_FEATURES="${PATCHRIGHT_DISABLED_FEATURES},${DOWNLOAD_DISABLED_FEATURES}"

# Enabled features mirror `enabledFeatures` (CDPScreenshotNewSurface is enabled
# unless PLAYWRIGHT_LEGACY_SCREENSHOT is set).
ENABLED_FEATURES="SkipListAccountsWithoutGaiaCookies"
if [ -z "${PLAYWRIGHT_LEGACY_SCREENSHOT:-}" ]; then
  ENABLED_FEATURES="CDPScreenshotNewSurface,${ENABLED_FEATURES}"
fi

# Args below mirror `chromiumSwitches`. The three that stop Chromium slowing
# down covered windows (background-timer-throttling, backgrounding-occluded-
# windows, renderer-backgrounding) are ours: Patchright 1.66 dropped them, but
# here a person watches the window through n.eko. Do NOT add:
#   --enable-automation, --disable-popup-blocking, --disable-component-update,
#   --disable-default-apps, --disable-extensions,
#   --disable-component-extensions-with-background-pages,
#   --disable-client-side-phishing-detection
# These are deliberately absent — they reintroduce automation fingerprints.
#
# Per-launch additions from chromium.js:265-313 that are relevant to us:
#   --user-data-dir, --remote-debugging-port (NOT --pipe; cross-container),
#   --no-sandbox (neko runs the browser as the X session user without
#     namespace setup; this is unavoidable in the m1k1o/neko base image).
#
# Neko-specific additions:
#   --display, --class, --window-position, --window-size, --app
#   --use-gl/--use-angle (SwiftShader is the only GL backend that works
#     reliably in this container; the WebGL renderer is the strongest
#     remaining fingerprint and is addressed at the docker-compose layer
#     via x11-gpu options when a host GPU is available).
"$CHROME_BIN" \
  --disable-field-trial-config \
  --disable-background-networking \
  --disable-background-timer-throttling \
  --disable-backgrounding-occluded-windows \
  --disable-breakpad \
  --no-default-browser-check \
  --disable-dev-shm-usage \
  --disable-features="${DISABLED_FEATURES}" \
  --enable-features="${ENABLED_FEATURES}" \
  --disable-hang-monitor \
  --disable-prompt-on-repost \
  --disable-renderer-backgrounding \
  --optimization-guide-performance-class=8 \
  --no-first-run \
  --password-store=basic \
  --use-mock-keychain \
  --no-service-autorun \
  --disable-search-engine-choice-screen \
  --enable-unsafe-swiftshader \
  --disable-stack-profiler \
  --disable-infobars \
  --disable-sync \
  --disable-blink-features=AutomationControlled \
  --user-data-dir=/home/user/.config/chromium \
  --no-sandbox \
  --window-position=0,0 \
  --window-size="${WIDTH},${HEIGHT}" \
  --class=RemoteBrowserApp \
  --display="${DISPLAY}" \
  --use-gl=angle \
  --use-angle=swiftshader \
  --remote-debugging-port=9222 \
  --remote-debugging-address=0.0.0.0 \
  --remote-allow-origins=* \
  --app='data:text/html,<meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:#000"></body>' \
  ${PROXY_FLAGS} \
  ${CHROMIUM_MOBILE_FLAGS} &
CHROME_PID=$!

read_screen_size() {
  xwininfo -root -display "${DISPLAY}" 2>/dev/null | awk '/Width:/ { width = $2 } /Height:/ { height = $2 } END { if (width && height) print width "x" height }'
}

# The browser's tab strip is of no use to a person signing in, and on a phone
# it takes a tenth of the height. Each window sits TAB_STRIP_HEIGHT above the
# top of the screen, so the strip is off screen and the address bar and the
# page fill it. The address bar stays: it tells the person which site their
# password goes to. The height is Chromium's tab strip height at 1x.
TAB_STRIP_HEIGHT=41

# Keep every visible browser window covering the screen below the tab strip.
# A window opened after launch (a connector's new tab opens a new window
# under --app) comes up a pixel or two smaller than the screen, and the
# window-settle probe then reports the surface unsettled. So compare each
# visible window on every tick, not only when the screen size changes.
#
# A failure is tried again on the next tick and never stops the browser. Each
# kind is logged once, so a window that stays wrong has a reason in the log.
FIT_NOTED=""
FIT_MISSES=0
note_fit_problem() {
  case "${FIT_NOTED}" in
    *"|$1|"*) return ;;
  esac
  FIT_NOTED="${FIT_NOTED}|$1|"
  echo "start-chromium: $2; trying again every second" >&2
}

fit_browser_windows_to_screen() {
  screen_size="$(read_screen_size)"
  case "${screen_size}" in
    ''|*[!0-9x]*|x*) note_fit_problem screen "cannot read the screen size, so the browser window is not fitted"; return ;;
  esac
  screen_width="${screen_size%x*}"
  screen_height="${screen_size#*x}"
  window_ids="$(xdotool search --onlyvisible --class RemoteBrowserApp 2>/dev/null || true)"
  # The first window that does not fit, for the log; empty when all fit.
  misfit=""
  misfit_kind=misfit
  if [ -z "${window_ids}" ]; then misfit="no browser window found"; misfit_kind=missing; fi
  for window_id in ${window_ids}; do
    window_box="$(xwininfo -id "${window_id}" -display "${DISPLAY}" 2>/dev/null | awk '
      /Absolute upper-left X:/ { x = $4 }
      /Absolute upper-left Y:/ { y = $4 }
      /Width:/ { width = $2 }
      /Height:/ { height = $2 }
      END { if (width != "" && height != "") print x " " y " " width " " height }')"
    case "${window_box}" in
      ''|*[!0-9\ -]*) note_fit_problem window "cannot read the size of a browser window"; continue ;;
    esac
    set -- ${window_box}
    window_x="$1"; window_y="$2"; window_width="$3"; window_height="$4"
    # Only an undersized window leaves part of the screen uncovered. An
    # oversized one is clipped to the screen and still settles, and Chromium
    # refuses widths under 500 px (phone screens), so shrinking it would be
    # retried forever without effect.
    want_width="${window_width}"
    if [ "${want_width}" -lt "${screen_width}" ]; then want_width="${screen_width}"; fi
    want_height="${window_height}"
    if [ "${want_height}" -lt "$((screen_height + TAB_STRIP_HEIGHT))" ]; then want_height="$((screen_height + TAB_STRIP_HEIGHT))"; fi
    if [ "${window_x}" != 0 ] || [ "${window_y}" != "-${TAB_STRIP_HEIGHT}" ] \
      || [ "${want_width}" != "${window_width}" ] || [ "${want_height}" != "${window_height}" ]; then
      if [ -z "${misfit}" ]; then
        misfit="a browser window is still ${window_width}x${window_height} at ${window_x},${window_y} on a ${screen_size} screen"
      fi
      place-window.py "${window_id}" 0 "-${TAB_STRIP_HEIGHT}" "${want_width}" "${want_height}" 2>/dev/null \
        || note_fit_problem place "place-window.py failed, so a browser window keeps its size"
    fi
  done
  if [ -z "${misfit}" ]; then FIT_MISSES=0; return; fi
  FIT_MISSES=$((FIT_MISSES + 1))
  if [ "${FIT_MISSES}" -ge 10 ]; then
    note_fit_problem "${misfit_kind}" "${misfit} after 10 tries"
  fi
}

trap 'kill "${CHROME_PID}" 2>/dev/null || true; wait "${CHROME_PID}" || true; exit 0' INT TERM
while kill -0 "${CHROME_PID}" 2>/dev/null; do
  fit_browser_windows_to_screen
  sleep 1
done
wait "${CHROME_PID}"
