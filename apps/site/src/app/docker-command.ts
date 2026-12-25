// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The command that runs DataConnect on a person's own server: the README's own block under "Run on your own server", line by line. docker-command.test.ts
// fails when the two differ, so change both together.

export const DOCKER_LINES: readonly string[] = [
  "docker run -d --name pdpp --restart unless-stopped \\",
  "  --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \\",
  "  -p 127.0.0.1:7662:3000 \\",
  "  -e PDPP_BIND_HOST=127.0.0.1 \\",
  "  -e PDPP_REFERENCE_ORIGIN=http://localhost:7662 \\",
  "  -e PDPP_TRUSTED_HOSTS=localhost,127.0.0.1 \\",
  "  -v pdpp_data:/var/lib/pdpp \\",
  "  ghcr.io/pdp-connect/data-connect/core:latest && docker logs -f pdpp",
];

/** Run on the person's own computer when the server has no screen: the setup page then opens there at the same address. Also in the README. */
export const TUNNEL_COMMAND = "ssh -L 7662:localhost:7662 you@your-server";

/** The same command on one line, as the copy button gives it. */
export const oneLine = (lines: readonly string[]): string => lines.map((line) => line.replace(/\s*\\$/, "").trim()).join(" ");
