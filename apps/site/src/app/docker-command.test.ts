// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The command the page gives for a person's own server is the README's, line by line, and the repository pages it links to exist.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { DOCKER_LINES, oneLine } from "./docker-command.ts";

const ROOT = new URL("../../../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, ROOT), "utf8");

test("the page's server command is the README's own", () => {
  const section = read("README.md").split(/^## /m).find((part) => part.startsWith("Run on your own server\n"));
  assert.ok(section, "README.md has the section");
  const command = [...section.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "").find((block) => block.startsWith("docker run "));
  assert.equal(command?.trimEnd(), DOCKER_LINES.join("\n"));
});

test("the README section the page links to for a server elsewhere brings the same port over SSH", () => {
  const page = readFileSync(new URL("(site)/page.tsx", import.meta.url), "utf8");
  assert.match(page, /README\.md#run-on-your-own-server`/);
  const section = read("README.md").split(/^## /m).find((part) => part.startsWith("Run on your own server\n"));
  const port = /-p 127\.0\.0\.1:(\d+):/.exec(DOCKER_LINES.join("\n"))?.[1];
  assert.ok(port, "the command says on which port the server listens");
  assert.ok(section?.includes(`\nssh -L ${port}:localhost:${port} `), "the SSH command brings that port");
  assert.ok(page.includes(`localhost:${port}/setup`), "the page opens that port");
});

test("the copy button gives the same words on one line", () => {
  assert.equal(oneLine(["docker run \\", "  -e A=1 \\", "  image && docker logs"]), "docker run -e A=1 image && docker logs");
  assert.doesNotMatch(oneLine(DOCKER_LINES), /[\\\n]/);
});

test("every page of the repository the site links to is on main and in this checkout", () => {
  const sources = ["(site)/page.tsx", "(site)/layout.tsx"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
  const links = [...sources.matchAll(/data-connect\/(?:tree|blob)\/([^/"`]+)\/([^"`#]*)|\$\{REPO\}\/(?:tree|blob)\/([^/"`]+)\/([^"`#]*)/g)].map((match) => ({ branch: match[1] ?? match[3], path: match[2] ?? match[4] ?? "" }));
  assert.ok(links.length > 0, "found the page's links into the repository");
  for (const { branch, path } of links) {
    assert.equal(branch, "main", path);
    assert.ok(existsSync(new URL(path, ROOT)), path);
  }
});
