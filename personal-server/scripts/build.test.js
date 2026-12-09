// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { after, describe, it } from "node:test"
import {
  assertImportsStayInsideDist,
  listProductionDependencyPaths,
  pruneUnsatisfiableAddons,
  resolveImportOnlyExport,
} from "./build.js"

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..")

describe("personal-server production dependency listing", () => {
  it("lists what production code reaches, nested copies included, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "personal-server-deps-"));
    try {
      const install = (dir, manifest) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
      };
      install(root, {
        dependencies: { hono: "1", "@scope/server": "1" },
        optionalDependencies: { "native-for-another-platform": "1" },
        devDependencies: { esbuild: "1" },
      });
      const modules = join(root, "node_modules");
      install(join(modules, "hono"), { dependencies: { zod: "1" } });
      install(join(modules, "zod"), {});
      // A dev dependency and the dependency it alone brings.
      install(join(modules, "esbuild"), { dependencies: { "dev-only-helper": "1" } });
      install(join(modules, "dev-only-helper"), {});
      // The scoped package pins its own, older zod, nested beside it.
      install(join(modules, "@scope", "server"), {
        dependencies: { zod: "0.9" },
        peerDependencies: { hono: "1" },
      });
      install(join(modules, "@scope", "server", "node_modules", "zod"), {});

      assert.deepEqual(
        listProductionDependencyPaths({ root }).sort(),
        [
          join(modules, "@scope", "server"),
          join(modules, "@scope", "server", "node_modules", "zod"),
          join(modules, "hono"),
          join(modules, "zod"),
        ].sort()
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("an install that is missing something production code needs", () => {
    const roots = []
    after(() => {
      for (const root of roots) rmSync(root, { recursive: true, force: true })
    })
    const install = (dir, manifest) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "package.json"), JSON.stringify(manifest))
    }
    const newRoot = () => {
      const root = mkdtempSync(join(tmpdir(), "personal-server-deps-"))
      roots.push(root)
      return root
    }

    it("fails, naming it, when a required dependency of the app is not installed", () => {
      const root = newRoot()
      install(root, { dependencies: { hono: "1", zod: "1" } })
      install(join(root, "node_modules", "hono"), {})
      assert.throws(() => listProductionDependencyPaths({ root }), /zod/)
    })

    it("fails, naming both, when a required dependency of an installed package is not installed", () => {
      const root = newRoot()
      install(root, { dependencies: { hono: "1" } })
      install(join(root, "node_modules", "hono"), { dependencies: { zod: "1" } })
      assert.throws(() => listProductionDependencyPaths({ root }), /hono[\s\S]*zod|zod[\s\S]*hono/)
    })

    it("fails when a required dependency exists only above the package root", () => {
      const outer = newRoot()
      install(join(outer, "node_modules", "hono"), {})
      const root = join(outer, "app")
      install(root, { dependencies: { hono: "1" } })
      assert.throws(() => listProductionDependencyPaths({ root }), /hono/)
    })

    it("fails when a required peer dependency is not installed", () => {
      const root = newRoot()
      install(root, { dependencies: { server: "1" } })
      install(join(root, "node_modules", "server"), { peerDependencies: { hono: "1" } })
      assert.throws(() => listProductionDependencyPaths({ root }), /hono/)
    })

    it("fails when a dependency is also declared as an optional peer and is not installed", () => {
      const root = newRoot()
      install(root, {
        dependencies: { hono: "1" },
        peerDependencies: { hono: "1" },
        peerDependenciesMeta: { hono: { optional: true } },
      })
      assert.throws(() => listProductionDependencyPaths({ root }), /hono/)
    })

    it("still skips an optional dependency, and an optional peer, that is not installed", () => {
      const root = newRoot()
      install(root, { dependencies: { server: "1" }, optionalDependencies: { "native-for-another-platform": "1" } })
      install(join(root, "node_modules", "server"), {
        peerDependencies: { "wanted-if-present": "1" },
        peerDependenciesMeta: { "wanted-if-present": { optional: true } },
      })
      assert.deepEqual(listProductionDependencyPaths({ root }), [join(root, "node_modules", "server")])
    })
  })

  it("agrees with the package manager on this package's real install", () => {
    // Only meaningful where the dependencies are installed; the build itself
    // needs them, so CI always has them.
    if (!existsSync(join(packageRoot, "node_modules", "hono"))) return;
    const paths = listProductionDependencyPaths({ root: packageRoot });
    assert.ok(paths.length > 0);
    assert.ok(paths.every(path => path.startsWith(join(packageRoot, "node_modules"))));
    assert.ok(paths.some(path => path.endsWith(join("node_modules", "hono"))));
    // A development dependency of the build must not be shipped.
    assert.ok(!paths.some(path => path.endsWith(join("node_modules", "@yao-pkg", "pkg"))));
  });
});

// Export resolution is delegated to Node, so these tests check *agreement with
// Node* rather than the behaviour of a second implementation.
//
// Each case builds a real package on disk with a valid, import-only export map,
// imports the specifier for real to learn Node's answer, then asks the build's
// resolver the same question. The previous hand-rolled resolver disagreed with
// Node on four of these; the last two are positive controls it already got
// right, and they must keep passing.
describe("import-only export resolution agrees with Node", () => {
  const roots = []
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  const FILES = [
    "node.js", "browser.js", "default.js", "b.js", "index.js",
    "a-thing.js", "star-thing.js", "long-m.js", "short-m.js.js",
    "qnode.js", "qbrowser.js",
  ]

  /** Build a package with `exports`, then return Node's answer and the build's. */
  async function bothAnswers(exports, specifier) {
    const root = mkdtempSync(join(tmpdir(), "export-map-"))
    roots.push(root)
    const pkg = join(root, "node_modules", "pkg")
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "pkg", version: "1.0.0", type: "module", exports })
    )
    for (const file of FILES) {
      writeFileSync(join(pkg, file), `export const which = ${JSON.stringify(file)}\n`)
    }

    const importer = join(root, "importer.mjs")
    writeFileSync(importer, `export { which } from ${JSON.stringify(specifier)}\n`)

    let node
    try {
      node = (await import(pathToFileURL(importer).href)).which
    } catch (error) {
      node = `ERR:${error.code}`
    }

    let build
    try {
      build = basename(resolveImportOnlyExport(specifier, importer, new Map()))
    } catch {
      build = "ERR:refused"
    }
    return { node, build }
  }

  // Defect 1: `node` applies to these files and outranks `browser`. The fixed
  // condition list never contained it, so the browser artifact was chosen.
  it("honours an applicable `node` condition over `browser`", async () => {
    const { node, build } = await bothAnswers(
      { "./x": { node: "./node.js", browser: "./browser.js", default: "./default.js" } },
      "pkg/x"
    )
    assert.equal(node, "node.js")
    assert.equal(build, node)
  })

  // Defect 2: conditions resolve in the order the *author* wrote them.
  it("respects author condition order rather than a fixed preference list", async () => {
    const { node, build } = await bothAnswers(
      { "./y": { default: "./default.js", browser: "./browser.js" } },
      "pkg/y"
    )
    assert.equal(node, "default.js")
    assert.equal(build, node)
  })

  // Defect 3: the same two faults one level down, inside a nested object.
  it("applies conditions correctly inside a nested condition object", async () => {
    const { node, build } = await bothAnswers(
      { "./q": { import: { node: "./qnode.js", browser: "./qbrowser.js" } } },
      "pkg/q"
    )
    assert.equal(node, "qnode.js")
    assert.equal(build, node)
  })

  // Defect 4: specificity compared prefix length only, so with equal prefixes
  // the winner depended on key order instead of on the longer pattern.
  it("orders wildcard specificity by the whole pattern, not the prefix alone", async () => {
    const { node, build } = await bothAnswers(
      { "./p/*": { import: "./short-*.js" }, "./p/*.js": { import: "./long-*.js" } },
      "pkg/p/m.js"
    )
    assert.equal(node, "long-m.js")
    assert.equal(build, node)
  })

  it("positive control: resolves a plain import-only subpath", async () => {
    const { node, build } = await bothAnswers(
      { "./b": { types: "./b.d.ts", import: "./b.js" } },
      "pkg/b"
    )
    assert.equal(node, "b.js")
    assert.equal(build, node)
  })

  it("positive control: resolves an import-only package root", async () => {
    const { node, build } = await bothAnswers({ ".": { import: "./index.js" } }, "pkg")
    assert.equal(node, "index.js")
    assert.equal(build, node)
  })

  // Refusal, not a guess: a subpath Node will not resolve must fail the build.
  it("refuses a subpath Node does not export rather than answering anyway", async () => {
    const { node, build } = await bothAnswers({ "./r": { require: "./r.cjs" } }, "pkg/r")
    assert.equal(node, "ERR:ERR_PACKAGE_PATH_NOT_EXPORTED")
    assert.equal(build, "ERR:refused")
  })
})

describe("artifact boundary", () => {
  const roots = []
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  function distWith(relativePath, contents) {
    const root = mkdtempSync(join(tmpdir(), "dist-boundary-"))
    roots.push(root)
    const file = join(root, relativePath)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
    return { root, file }
  }

  it("rejects an import that climbs out of the dist", () => {
    const { root, file } = distWith(
      "node_modules/@opendatalabs/personal-server-ts-core/dist/client.js",
      'import { buildWeb3SignedHeader } from "../../../../../node_modules/@opendatalabs/vana-sdk/dist/index.browser.js";\n'
    )
    assert.throws(() => assertImportsStayInsideDist([file], root), {
      message: /1 import\(s\).*resolve outside/s,
    })
    assert.throws(() => assertImportsStayInsideDist([file], root), {
      message: /client\.js:1 imports \.\.\/\.\.\/\.\.\/\.\.\/\.\.\/node_modules/,
    })
  })

  it("accepts the sibling-package path a self-contained artifact uses", () => {
    const { root, file } = distWith(
      "node_modules/@opendatalabs/personal-server-ts-core/dist/client.js",
      'import { buildWeb3SignedHeader } from "../../vana-sdk/dist/index.browser.js";\n'
    )
    assert.doesNotThrow(() => assertImportsStayInsideDist([file], root))
  })

  // Bare specifiers are Node's job to resolve out of `dist/node_modules` at
  // runtime; this check is only about the relative paths the build writes.
  it("ignores bare specifiers and non-import lines", () => {
    const { root, file } = distWith(
      "node_modules/@opendatalabs/personal-server-ts-core/dist/client.js",
      [
        'import hono from "hono";',
        '// import x from "../../../../../elsewhere.js";',
        'const from = "../../../../../not-an-import.js";',
        "",
      ].join("\n")
    )
    assert.doesNotThrow(() => assertImportsStayInsideDist([file], root))
  })

  it("names every escaping import, not just the first", () => {
    const { root, file } = distWith(
      "node_modules/@opendatalabs/personal-server-ts-core/dist/client.js",
      [
        'import a from "../../../../../node_modules/one/index.js";',
        'export { b } from "../../../../../node_modules/two/index.js";',
        "",
      ].join("\n")
    )
    assert.throws(() => assertImportsStayInsideDist([file], root), {
      message: /2 import\(s\)/,
    })
  })
})

describe("Linux native addon staging", () => {
  const roots = []
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it("prunes foreign-architecture ELF addons and keeps the native one", () => {
    const root = mkdtempSync(join(tmpdir(), "native-addon-"))
    roots.push(root)
    const native = join(root, "linux-x64.node")
    const foreign = join(root, "linux-arm64.node")
    for (const addon of [native, foreign]) writeFileSync(addon, "fixture addon\n")

    pruneUnsatisfiableAddons({
      addons: [native, foreign],
      distRoot: root,
      platformName: "linux",
      hostMachine: "Advanced Micro Devices X86-64",
      hostLibc: "libc.so.6",
      machineForAddon: addon =>
        addon === native ? "Advanced Micro Devices X86-64" : "AArch64",
      libcForAddon: () => "libc.so.6",
    })

    assert.equal(existsSync(native), true)
    assert.equal(existsSync(foreign), false)
  })
})
