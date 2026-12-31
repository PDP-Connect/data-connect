# syntax=docker/dockerfile:1.6

# Global ARG — re-declared inside each FROM stage that uses it. Default
# pinned to a specific neko/chromium digest so the upstream base never
# changes underneath us; bumping requires an explicit edit.
ARG NEKO_DEFAULT_BASE_IMAGE=ghcr.io/m1k1o/neko/chromium:3.2.0@sha256:270face8b8111e639744fb7bcdbbf0deed227900bb89d58b2f8adfc12af8c41e
# Another base image, for people who bring their own. Unset or empty means the default.
ARG NEKO_BASE_IMAGE=

# ─── Stage 1: fetch Patchright's bundled Chromium ─────────────────────────
# We bake Patchright's binary into the neko image so the X server displays
# the same patched build the upstream Patchright maintainers ship. This is
# what gives us the C-level stealth patches (navigator.webdriver, permissions
# API quirks, CDP-leak fixes that exist below the JS boundary). Driver-side
# stealth (no Runtime.enable, Route-based init injection) is owned by the
# reference container's `chromium.connectOverCDP(...)` call and is
# independent of which binary is on disk here — but the binary patches only
# come from this binary.
#
# The exact Patchright version is read from the workspace manifest below, so
# n.eko's binary stays in lockstep with the reference-side driver without a
# second authoritative pin.
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS patchright-chromium
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /opt/patchright-browsers /tmp/patchright-install
WORKDIR /tmp/patchright-install
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/patchright-browsers
COPY docker/neko/install-patchright-chromium.sh /usr/local/bin/install-patchright-chromium.sh
COPY reference-implementation/package.json /tmp/reference-implementation-package.json
# Initialise a throwaway package.json so npm doesn't try to write tracker
# metadata into the cache mount (which conflicts with --mount=type=cache).
#
# We deliberately do NOT run `npx patchright install chromium`: its
# out-of-process extractor (extract-zip/yauzl) hangs indefinitely after the
# download completes in some sandboxed/overlayfs build environments — the zip
# arrives intact, the child logs "extracting archive", and the extraction
# promise never resolves, stalling the Docker build at this stage. The bytes
# are never the problem (`unzip` of the same archive finishes in seconds), so
# install-patchright-chromium.sh reproduces the exact on-disk layout a real
# `patchright install` leaves (chromium-<revision>/chrome-linux64/chrome +
# INSTALLATION_COMPLETE marker) while extracting with the system `unzip`. The
# revision/version are read from the patchright-core package just installed;
# changing the workspace dependency updates the download automatically.
RUN PATCHRIGHT_VERSION="$(node --input-type=module -e "import { readFileSync } from 'node:fs'; const version = JSON.parse(readFileSync('/tmp/reference-implementation-package.json', 'utf8')).dependencies.patchright; if (!/^\\d+\\.\\d+\\.\\d+$/.test(version)) throw new Error('Patchright dependency must be exact, got: ' + version); process.stdout.write(version)")" \
  && echo '{"name":"patchright-installer","private":true,"version":"0.0.0"}' > package.json \
  && npm install --no-save "patchright@${PATCHRIGHT_VERSION}" \
  && chmod +x /usr/local/bin/install-patchright-chromium.sh \
  && /usr/local/bin/install-patchright-chromium.sh /tmp/patchright-install

# ─── Stage 2: neko runtime ────────────────────────────────────────────────
FROM ${NEKO_BASE_IMAGE:-$NEKO_DEFAULT_BASE_IMAGE} AS neko-runtime
USER root

# Earlier copies of .env.docker name the old base, which would hold this update
# back unseen. That image reports no version ("dev"), so compare the one line we
# shipped; any other base is somebody's own choice.
ARG NEKO_BASE_IMAGE
RUN case "$NEKO_BASE_IMAGE" in \
  *@sha256:13264ee217ecccda06b07aa7543dc12d8f9a423ace344b6bda6ebf6d2ecea193) \
    echo 'This version needs a newer shared browser. Delete the NEKO_BASE_IMAGE line from .env.docker, then build again.' >&2; \
    exit 1;; \
  esac

# Copy Patchright's downloaded Chromium tree (chromium-XXXX/, ffmpeg-XXXX/)
# from the patchright-chromium stage. start-chromium.sh resolves the binary
# at runtime by globbing /opt/patchright-browsers/chromium-*/chrome-linux64/chrome
# so version bumps don't require touching the script.
COPY --from=patchright-chromium /opt/patchright-browsers /opt/patchright-browsers

# Install Google Chrome alongside the preferred Patchright Chromium tree as an
# explicit comparison/fallback channel. start-chromium.sh prefers Patchright's
# bundled Chromium, then google-chrome-stable, then system Chromium so the image
# still boots if the preferred binary is unavailable.
RUN apt-get update \
  && apt-get install -y --no-install-recommends --no-upgrade curl gnupg \
  && install -d -m 0755 /etc/apt/keyrings \
  && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
       | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
  && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
       > /etc/apt/sources.list.d/google-chrome.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends google-chrome-stable \
  && rm -rf /var/lib/apt/lists/*

# Confirm the base still uses the files we replace below.
RUN set -eu; \
  if ! grep -Fq ' -config /etc/neko/xorg.conf ' /etc/neko/supervisord.conf || ! test -f /etc/neko/xorg.conf; then \
    echo 'n.eko base image no longer starts Xorg with /etc/neko/xorg.conf' >&2; exit 1; \
  fi; \
  if ! grep -Fxq 'files=/etc/neko/supervisord/*.conf' /etc/neko/supervisord.conf; then \
    echo 'n.eko base image no longer includes /etc/neko/supervisord/*.conf' >&2; exit 1; \
  fi; \
  for program in chromium openbox; do \
    if ! grep -Fxq "[program:$program]" /etc/neko/supervisord/chromium.conf; then \
      echo "n.eko base image is missing the $program program in /etc/neko/supervisord/chromium.conf" >&2; exit 1; \
    fi; \
  done
COPY docker/neko/xorg.conf /etc/neko/xorg.conf
COPY docker/neko/neko.yaml /etc/neko/neko.yaml
COPY docker/neko/policies.json /etc/chromium/policies/managed/policies.json
# Same policy file is also installed under Chrome's managed-policy path so
# the policies apply whether start-chromium.sh boots google-chrome-stable
# or falls back to /usr/bin/chromium.
RUN install -d /etc/opt/chrome/policies/managed \
  && cp /etc/chromium/policies/managed/policies.json \
        /etc/opt/chrome/policies/managed/policies.json
# CA distrust policy, kept separate from policies.json so it applies to every
# browser start-chromium.sh may launch. Each branding reads its own machine
# policy directory: Chrome for Testing (the Patchright binary)
# /etc/opt/chrome_for_testing, google-chrome-stable /etc/opt/chrome, system
# Chromium /etc/chromium. See docker/chrome-policy/README.md.
RUN --mount=type=bind,source=docker/chrome-policy/distrusted-cas.json,target=/tmp/pdpp-distrusted-cas.json \
  for dir in /etc/opt/chrome_for_testing/policies/managed /etc/opt/chrome/policies/managed /etc/chromium/policies/managed; do \
    install -D -o root -g root -m 0644 /tmp/pdpp-distrusted-cas.json "${dir}/pdpp-distrusted-cas.json" || exit 1; \
  done
# Save-password and breach prompts stay off in every browser start-chromium.sh may
# launch. They are kept out of policies.json because that file is not installed under
# /etc/opt/chrome_for_testing, the directory the Patchright browser reads, so a prompt
# there appeared over the page and a phone could not reach it.
RUN --mount=type=bind,source=docker/neko/password-prompts-policy.json,target=/tmp/pdpp-password-prompts-policy.json \
  for dir in /etc/opt/chrome_for_testing/policies/managed /etc/opt/chrome/policies/managed /etc/chromium/policies/managed; do \
    install -D -o root -g root -m 0644 /tmp/pdpp-password-prompts-policy.json "${dir}/pdpp-password-prompts.json" || exit 1; \
  done
COPY docker/neko/chromium.conf /etc/neko/supervisord/chromium.conf
COPY docker/neko/cdp-proxy.conf /etc/neko/supervisord/cdp-proxy.conf
COPY docker/neko/start-chromium.sh /usr/local/bin/start-chromium.sh
COPY docker/neko/start-neko.sh /usr/local/bin/start-neko.sh
COPY docker/neko/cdp-proxy.py /usr/local/bin/cdp-proxy.py
COPY docker/neko/place-window.py /usr/local/bin/place-window.py

# Dynamic browsers mount their saved profiles here. Static browsers use the
# directory in the image and need it writable by the same user.
RUN install -d -o "$USER" -g "$(id -gn "$USER")" -m 0700 /home/user/.config/chromium

RUN set -eu; \
  chmod +x /usr/local/bin/start-chromium.sh /usr/local/bin/start-neko.sh /usr/local/bin/cdp-proxy.py /usr/local/bin/place-window.py; \
  neko_command='^command=/usr/bin/neko serve --server\.static "/var/www"$'; \
  if ! grep -q "$neko_command" /etc/neko/supervisord.conf; then \
    echo 'n.eko base image is missing the server command in /etc/neko/supervisord.conf' >&2; exit 1; \
  fi; \
  sed -i "s#$neko_command#command=/usr/local/bin/start-neko.sh#" /etc/neko/supervisord.conf; \
  openbox_rule='^[[:space:]]*<application class="Chromium\*" name="chromium\*" role="browser">$'; \
  if ! grep -q "$openbox_rule" /etc/neko/openbox.xml; then \
    echo 'n.eko base image is missing the Chromium application rule in /etc/neko/openbox.xml' >&2; exit 1; \
  fi; \
  sed -i '/'"$openbox_rule"'/i\    <application class="RemoteBrowserApp">\
      <decor>no</decor>\
      <position force="yes">\
        <x>0</x>\
        <y>0</y>\
      </position>\
      <focus>yes</focus>\
      <layer>normal</layer>\
    </application>\
' /etc/neko/openbox.xml; \
  printf '#!/bin/sh\nrm -f /tmp/.X99-lock /tmp/.X11-unix/X99 /tmp/xf86-input-neko.sock\nrm -f /home/user/.config/chromium/SingletonLock /home/user/.config/chromium/SingletonSocket /home/user/.config/chromium/SingletonCookie\nexec "$@"\n' > /usr/local/bin/pdpp-neko-entrypoint.sh; \
  chmod +x /usr/local/bin/pdpp-neko-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/pdpp-neko-entrypoint.sh"]
CMD ["/usr/bin/supervisord", "-c", "/etc/neko/supervisord.conf"]
