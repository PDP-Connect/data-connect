// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/**
 * Build script for personal-server
 *
 * 1. Uses esbuild to bundle all dependencies into a single CJS file
 * 2. Uses @yao-pkg/pkg to create a standalone binary with Node.js
 */

import { execSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, rmSync, readdirSync, statSync, lstatSync, readlinkSync, cpSync, writeFileSync, readFileSync } from 'fs';
import { join, dirname, resolve, relative, sep } from 'path';
import { fileURLToPath } from 'url';
import { platform, arch } from 'os';
import { createRequire } from 'module';
import { isMainModule } from '../../scripts/is-main-module.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DIST = join(ROOT, 'dist');

const PLATFORM = platform();
const ARCH = arch();

function log(msg) {
  console.log(`[build] ${msg}`);
}

function exec(cmd, opts = {}) {
  log(`Running: ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd: ROOT, ...opts });
}

function getPkgTarget() {
  const nodeVersion = 'node22';
  if (PLATFORM === 'darwin') {
    return ARCH === 'arm64'
      ? `${nodeVersion}-macos-arm64`
      : `${nodeVersion}-macos-x64`;
  } else if (PLATFORM === 'win32') {
    return `${nodeVersion}-win-x64`;
  }
  return `${nodeVersion}-linux-x64`;
}

function getOutputName() {
  const base = 'personal-server';
  return PLATFORM === 'win32' ? `${base}.exe` : base;
}

/**
 * Replace symlinks in node_modules with actual copies.
 * Required so esbuild and pkg can resolve file: dependencies.
 * Note: With npm packages from registry, symlinks are less common,
 * but we keep this for any linked local development.
 */
function dereferenceSymlinks() {
  const nodeModules = join(ROOT, 'node_modules');

  // Check scoped entries (e.g. @opendatalabs/*)
  const scopes = ['@opendatalabs'];
  for (const scope of scopes) {
    const scopeDir = join(nodeModules, scope);
    if (!existsSync(scopeDir)) continue;

    for (const entry of readdirSync(scopeDir)) {
      const entryPath = join(scopeDir, entry);
      if (existsSync(entryPath) && lstatSync(entryPath).isSymbolicLink()) {
        const realPath = resolve(dirname(entryPath), readlinkSync(entryPath));
        log(`Dereferencing symlink: ${entry} -> ${realPath}`);
        rmSync(entryPath, { recursive: true });
        cpSync(realPath, entryPath, { recursive: true });
      }
    }
  }
}

function collectJsFiles(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(entryPath, files);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(entryPath);
    }
  }
  return files;
}

function toImportPath(fromFile, toFile) {
  const rel = relative(dirname(fromFile), toFile).replace(/\\/g, '/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

// Walk `node_modules` upward from the importing file, the way Node resolves a
// bare specifier, and answer with the first copy of the package that is
// actually visible to it.
//
// A fixed `DIST/node_modules` lookup was right only while one copy of each
// package existed. It stopped being right when personal-server-ts-mcp pinned
// `personal-server-ts-core` at exactly 0.2.0 while personal-server-ts-server
// requires 1.16.1: the hoisted install nests the 0.2.0 copy under ts-mcp, and the two versions
// do not export the same subpaths. `./gateway` exists in 0.2.0 and was removed
// in 1.x, so ts-mcp's own `import ... from "@opendatalabs/personal-server-ts-core/gateway"`
// was being answered from the top-level 1.16.1 package.json, which has no such
// entry, and the build stopped on a subpath that is present on disk in the copy
// that importer resolves.
function packageRootFor(packageName, fromFile) {
  const segments = packageName.split('/');
  let directory = dirname(fromFile);
  for (;;) {
    const candidate = join(directory, 'node_modules', ...segments);
    if (existsSync(join(candidate, 'package.json'))) {
      return candidate;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return null;
    }
    directory = parent;
  }
}

function resolveWorkspaceSpecifier(specifier, fromFile, packageJsonCache) {
  const workspacePackages = [
    '@opendatalabs/personal-server-ts-core',
    '@opendatalabs/personal-server-ts-mcp',
  ];
  const packageName = workspacePackages.find(
    candidate => specifier === candidate || specifier.startsWith(`${candidate}/`)
  );
  if (!packageName) return null;

  const packageRoot =
    packageRootFor(packageName, fromFile) ?? join(DIST, 'node_modules', ...packageName.split('/'));
  const packageJsonPath = join(packageRoot, 'package.json');
  const packageJson =
    packageJsonCache.get(packageJsonPath) ??
    JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  packageJsonCache.set(packageJsonPath, packageJson);

  const exportKey =
    specifier === packageName ? '.' : `./${specifier.slice(packageName.length + 1)}`;
  const exportEntry = packageJson.exports?.[exportKey];
  const importTarget =
    typeof exportEntry === 'string'
      ? exportEntry
      : exportEntry?.import ?? exportEntry?.default ?? null;

  if (!importTarget) {
    throw new Error(`Missing export mapping for ${specifier} in ${packageJsonPath}`);
  }

  return join(packageRoot, importTarget);
}

// Every copy of a package under a `node_modules` tree, top level and nested.
// A hoisted install nests a second copy whenever two dependents pin incompatible ranges, and
// a step that treats the top-level copy as the only one silently leaves the
// nested one as it found it.
function findPackageCopies(nodeModulesRoot, packageName) {
  const copies = [];
  if (!existsSync(nodeModulesRoot)) return copies;

  for (const entry of readdirSync(nodeModulesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    if (entry.name === packageName) {
      copies.push(join(nodeModulesRoot, entry.name));
      continue;
    }

    // Scopes hold packages rather than being one, so descend a level.
    const children = entry.name.startsWith('@')
      ? readdirSync(join(nodeModulesRoot, entry.name), { withFileTypes: true })
          .filter(child => child.isDirectory())
          .map(child => join(nodeModulesRoot, entry.name, child.name))
      : [join(nodeModulesRoot, entry.name)];

    for (const child of children) {
      copies.push(...findPackageCopies(join(child, 'node_modules'), packageName));
    }
  }

  return copies;
}

/** Every `.node` addon under a directory, at any depth. */
function collectNativeAddons(dir, found = []) {
  if (!existsSync(dir)) return found;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) collectNativeAddons(entryPath, found);
    else if (entry.isFile() && entry.name.endsWith('.node')) found.push(entryPath);
  }

  return found;
}

/**
 * The C library an ELF file needs, or `null` for anything that is not a native
 * ELF for this machine.
 *
 * Read straight from the `DT_NEEDED` entries rather than inferred from the
 * filename: packages disagree about naming (`linuxmusl-x64.node` for
 * better-sqlite3, `secp256k1.musl.node` for secp256k1), and a name is a claim
 * while the dynamic section is the fact linuxdeploy will act on.
 */
function neededLibc(addonPath) {
  // `-d` needs a parsable ELF; anything else (Mach-O, PE) exits non-zero and is
  // not our problem -- see below.
  const result = spawnSync('readelf', ['-d', addonPath], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return null;

  const needed = [...result.stdout.matchAll(/Shared library: \[([^\]]+)\]/g)].map(m => m[1]);
  return needed.find(lib => lib.startsWith('libc.')) ?? null;
}

function elfMachine(addonPath) {
  const result = spawnSync('readelf', ['-h', addonPath], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return null;
  return result.stdout.match(/^\s*Machine:\s*(.+)$/m)?.[1]?.trim() ?? null;
}

/**
 * Delete bundled addons that this Linux build cannot load.
 *
 * Packages that ship prebuilt binaries ship one per platform they support, and
 * exactly one of them is ever loadable here. The rest are usually just weight.
 * On Linux they are not: linuxdeploy walks the AppDir and resolves every
 * `DT_NEEDED` entry it finds. appimagetool also rejects an AppDir that mixes
 * native and foreign-architecture ELF files.
 *
 * Mach-O and PE addons are not Linux ELF files, so linuxdeploy skips them. A
 * foreign-architecture Linux addon must be removed: it makes the AppImage
 * architecture ambiguous and cannot be loaded by the shipped binary. A *musl*
 * addon is also a native-architecture ELF, so linuxdeploy parses it and tries
 * to resolve its musl loader. It needs `libc.musl-x86_64.so.1`, which does not
 * exist on a glibc runner. Tauri discards linuxdeploy's output and reports only
 * `failed to run linuxdeploy`.
 *
 * Two packages in this bundle ship one: better-sqlite3
 * (`prebuilds/linuxmusl-x64.node`) and secp256k1
 * (`prebuilds/linux-x64/secp256k1.musl.node`). Matching on the libc rather than
 * on either package's naming scheme is what makes this cover both, and the next
 * one.
 *
 * This removes no capability. Both Linux bundle targets, `appimage` and `deb`,
 * are glibc formats, so a musl addon could never have been the one loaded from
 * either; the matching glibc build sits beside each one and is untouched.
 */
export function pruneUnsatisfiableAddons({
  distRoot = DIST,
  addons = collectNativeAddons(join(distRoot, 'node_modules')),
  platformName = PLATFORM,
  hostMachine = elfMachine(process.execPath),
  hostLibc = neededLibc(process.execPath) ?? 'libc.so.6',
  machineForAddon = elfMachine,
  libcForAddon = neededLibc,
} = {}) {
  if (platformName !== 'linux') return [];

  const removed = [];
  for (const addon of addons) {
    const machine = machineForAddon(addon);
    if (machine !== null && hostMachine !== null && machine !== hostMachine) {
      rmSync(addon, { force: true });
      removed.push(`${relative(distRoot, addon)} (needs architecture ${machine})`);
      continue;
    }

    const libc = libcForAddon(addon);
    // `null` is a non-ELF addon. Leave it in place; linuxdeploy skips it.
    if (libc === null || libc === hostLibc) continue;

    rmSync(addon, { force: true });
    removed.push(`${relative(distRoot, addon)} (needs ${libc})`);
  }

  if (removed.length === 0) return removed;

  for (const entry of removed) log(`Removed unloadable addon ${entry}.`);
  log(`Pruned ${removed.length} addon(s) this Linux build cannot load.`);
  return removed;
}

function resolveCopiedImportSpecifier(specifier, fromFile, packageJsonCache) {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('node:')
  ) {
    return null;
  }

  if (
    specifier === '@opendatalabs/personal-server-ts-core' ||
    specifier.startsWith('@opendatalabs/personal-server-ts-core/') ||
    specifier === '@opendatalabs/personal-server-ts-mcp' ||
    specifier.startsWith('@opendatalabs/personal-server-ts-mcp/')
  ) {
    return resolveWorkspaceSpecifier(specifier, fromFile, packageJsonCache);
  }

  const requireFromFile = createRequire(fromFile);
  try {
    return requireFromFile.resolve(specifier);
  } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error;
    }
    // The files being rewritten here are ESM, so a subpath their author
    // published under `import` alone is legitimate and `require.resolve` is
    // simply the wrong resolver for it. That only started to matter when
    // personal-server-ts-core began routing through `@opendatalabs/vana-sdk`,
    // whose `./browser` and `./*` entries carry `types` and `import` and no
    // `require` -- correct for a browser build, which has no CJS artifact to
    // point at. Every dependency before it shipped dual CJS/ESM, so the CJS
    // resolver happened to answer for all of them.
    //
    // The ESM resolver is consulted only on this error, so every specifier
    // that resolves today keeps resolving to the same file it resolves to
    // now. Widening it to the first choice would re-point the other
    // specifiers at their ESM artifacts, which is a larger change than the
    // one this failure calls for.
    //
    // `import.meta.resolve(specifier, parentURL)` cannot do this job. Its
    // second argument exists only under `--experimental-import-meta-resolve`,
    // and this build runs plain `node scripts/build.js`. Without the flag Node
    // does not reject the extra argument, it silently ignores it and resolves
    // from *this file* -- `personal-server/scripts/build.js` -- so every
    // import-only specifier was answered out of the build tree's own
    // `personal-server/node_modules` rather than out of the copy sitting in
    // `dist`. `toImportPath` then faithfully wrote the relative path to that
    // answer, which is how the shipped artifact came to hold
    // `../../../../../node_modules/@opendatalabs/vana-sdk/dist/index.browser.js`:
    // an absolute dependency on the build machine, fatal the moment the dist
    // is moved anywhere else. `assertImportsStayInsideDist` now fails the
    // build on any such path, so this cannot regress silently.
    return resolveImportOnlyExport(specifier, fromFile, packageJsonCache);
  }
}

// Resolve a subpath its author published under `import` alone, starting from
// the *importing file* -- which during this step is the copy under `dist`, not
// the original in the build tree.
//
// This asks Node itself rather than reimplementing `exports`. The previous
// version walked the map by hand under a fixed condition list of
// `['browser', 'import', 'module', 'default']`, and disagreed with real Node on
// every export-map form that list cannot express:
//
//  - **`node` was never consulted.** These files are ESM run by Node, so `node`
//    applies and outranks `browser`. For `{ node, browser, default }` the hand
//    resolver picked the browser artifact; Node picks the node one.
//  - **Author order was disregarded.** The spec resolves conditions in the
//    order the *author* wrote them, not in the consumer's preference order. For
//    `{ default, browser }` Node takes `default` because it is listed first;
//    iterating a fixed list took `browser`.
//  - **Nested condition objects repeated both faults** one level down, e.g.
//    `{ import: { node, browser } }`.
//  - **Wildcard specificity was incomplete.** Only prefix length was compared,
//    so between `./p/*` and `./p/*.js` the winner depended on key order rather
//    than on the longer pattern.
//
// `import.meta.resolve(specifier, parentURL)` still cannot do this job, for the
// reason recorded above: the second argument needs
// `--experimental-import-meta-resolve`, and without it Node silently ignores
// the argument and resolves from *this* file. So the resolver is run in a short
// child process whose `--input-type=module` evaluation is rooted at the
// importing file's own directory, where the one-argument form resolves exactly
// as the shipped file will. That is Node's real resolver, including conditions,
// author order, wildcards and `null` blocks, with no second implementation to
// drift.
//
// `packageJsonCache` is retained for callers but no longer consulted here:
// resolution is delegated, so there is no map for this function to read.
export function resolveImportOnlyExport(specifier, fromFile, _packageJsonCache) {
  const from = dirname(fromFile);
  const probe = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', `process.stdout.write(import.meta.resolve(${JSON.stringify(specifier)}))`],
    { cwd: from, encoding: 'utf8' }
  );

  if (probe.status !== 0) {
    // Refuse rather than guess. An unresolvable or unsupported specifier must
    // fail the build loudly; the old code's fallback answer was the defect.
    throw new Error(
      `Cannot resolve ${specifier} from ${fromFile}: ${(probe.stderr || '').trim() || 'node resolution failed'}`
    );
  }

  const resolved = probe.stdout.trim();
  if (!resolved.startsWith('file:')) {
    throw new Error(`Refusing non-file resolution for ${specifier} from ${fromFile}: ${resolved}`);
  }
  return fileURLToPath(resolved);
}

function rewriteCopiedPackageImports() {
  const packageJsonCache = new Map();
  const jsFiles = [
    ...collectJsFiles(
      join(DIST, 'node_modules', '@opendatalabs', 'personal-server-ts-core', 'dist')
    ),
    ...collectJsFiles(
      join(DIST, 'node_modules', '@opendatalabs', 'personal-server-ts-server', 'dist')
    ),
    ...collectJsFiles(
      join(DIST, 'node_modules', '@opendatalabs', 'personal-server-ts-mcp', 'dist')
    ),
  ];

  for (const file of jsFiles) {
    const original = readFileSync(file, 'utf8');
    const rewritten = original
      .split('\n')
      .map(line => {
        const trimmed = line.trimStart();
        if (
          !(trimmed.startsWith('import ') || trimmed.startsWith('export ')) ||
          !trimmed.includes(' from ')
        ) {
          return line;
        }

        return line.replace(/from\s+(["'])([^"'`]+)\1/, (match, quote, specifier) => {
          const target = resolveCopiedImportSpecifier(specifier, file, packageJsonCache);
          if (!target) {
            return match;
          }
          const importPath = toImportPath(file, target);
          return match.replace(specifier, importPath);
        });
      })
      .join('\n');

    if (rewritten !== original) {
      writeFileSync(file, rewritten);
    }
  }

  assertImportsStayInsideDist(jsFiles);
}

/**
 * The artifact boundary, checked rather than hoped for.
 *
 * `dist` is the whole deliverable: the executable, and beside it the full
 * production dependency tree this build copies in. Everything a shipped file
 * imports has to be reachable from within that directory, because the host is
 * promised nothing else -- no `personal-server/node_modules`, no repository, no
 * npm install. A relative import that climbs out of `dist` reads a path that
 * exists only on the machine that built it.
 *
 * That is not hypothetical. This build shipped
 * `../../../../../node_modules/@opendatalabs/vana-sdk/dist/index.browser.js`,
 * which booted fine in place and died with `Cannot find module` the first time
 * the dist was copied anywhere else -- a defect no in-place smoke test can see,
 * and one four green platform builds did not catch. So the boundary is asserted
 * here, in the step that writes these paths, where the failure names the file
 * and the specifier that caused it.
 *
 * Scope is honest and narrow: this checks the static relative imports this
 * build itself rewrote. It does not model `require()`, dynamic `import()`, or
 * the bare specifiers left for Node to resolve out of `dist/node_modules` at
 * runtime. The relocated-boot check in `verify-artifact-relocatable.js` is what
 * exercises the rest.
 */
export function assertImportsStayInsideDist(jsFiles, distRoot = DIST) {
  const escaping = [];

  for (const file of jsFiles) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      const trimmed = line.trimStart();
      if (
        !(trimmed.startsWith('import ') || trimmed.startsWith('export ')) ||
        !trimmed.includes(' from ')
      ) {
        return;
      }
      const match = /from\s+(["'])([^"'`]+)\1/.exec(line);
      if (!match) return;

      const specifier = match[2];
      if (!specifier.startsWith('.')) return;

      const target = resolve(dirname(file), specifier);
      if (target === distRoot || target.startsWith(distRoot + sep)) return;

      escaping.push(`${relative(distRoot, file)}:${index + 1} imports ${specifier}`);
    });
  }

  if (escaping.length === 0) return;

  throw new Error(
    [
      `${escaping.length} import(s) in the built artifact resolve outside ${distRoot}.`,
      'The dist is the whole deliverable; a path that leaves it only works on this machine.',
      ...escaping.map(entry => `  ${entry}`),
    ].join('\n')
  );
}

// The directories under `<root>/node_modules` that production code can reach:
// every dependency, optional dependency and installed peer of the package, and
// of each of those in turn, found the way Node finds them -- the nearest
// node_modules going up from the requiring package. This reads the installed
// tree itself rather than asking a package manager to describe it. `npm ls`
// and `pnpm ls --parseable` both answer from the manifests, and pnpm's hoisted
// layout reports every hoisted development dependency as "unsaved" among the
// production ones, which would ship the whole build toolchain in the app.
export function listProductionDependencyPaths({ root = ROOT } = {}) {
  const found = new Set();
  const missing = [];

  const resolveFrom = (packageDir, name) => {
    for (let dir = packageDir; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
      if (dir === root || dirname(dir) === dir) return undefined;
    }
  };

  const visit = packageDir => {
    const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
    const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
    const optionalPeers = Object.entries(manifest.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta?.optional)
      .map(([name]) => name);
    // An ordinary dependency is required whatever else the manifest says of the
    // name; only a peer dependency can be marked optional as a peer.
    const required = new Set([
      ...Object.keys(manifest.dependencies ?? {}).filter(name => !optional.has(name)),
      ...Object.keys(manifest.peerDependencies ?? {}).filter(name => !optionalPeers.includes(name)),
    ]);
    const names = new Set([
      ...required,
      ...optional,
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]);
    for (const name of names) {
      const dependencyDir = resolveFrom(packageDir, name);
      if (!dependencyDir) {
        // An optional dependency for another platform, or an optional peer, is
        // legitimately not installed. A required one that cannot be found
        // inside the package root means the install is incomplete, and the app
        // built from it would be too.
        if (required.has(name)) {
          missing.push(`${name} (needed by ${relative(root, packageDir) || manifest.name || '.'})`);
        }
        continue;
      }
      if (found.has(dependencyDir)) continue;
      found.add(dependencyDir);
      visit(dependencyDir);
    }
  };

  visit(root);
  if (missing.length > 0) {
    throw new Error(
      [
        `${missing.length} required dependenc${missing.length === 1 ? 'y is' : 'ies are'} not installed under ${root}/node_modules.`,
        'The install is incomplete; run `pnpm install --frozen-lockfile` in this package.',
        ...missing.map(entry => `  ${entry}`),
      ].join('\n')
    );
  }
  return [...found];
}

async function build() {
  log('Starting personal-server build...');

  if (existsSync(DIST)) {
    rmSync(DIST, { recursive: true });
  }
  mkdirSync(DIST, { recursive: true });

  // Dereference symlinks so esbuild can resolve all imports
  dereferenceSymlinks();

  // Step 1: Bundle with esbuild into a single CJS file
  const bundlePath = join(DIST, 'bundle.cjs');
  log('Bundling with esbuild...');

  // Patch require resolution so native addons load from beside the executable
  // Also provide import.meta.url shim for ESM code bundled to CJS
  // Must redirect better-sqlite3, bindings, and file-uri-to-path to external node_modules
  const nativeModulesList = ['better-sqlite3', 'bindings', 'file-uri-to-path'];
  const runtimeExternalModules = [
    '@opendatalabs/personal-server-ts-server/config',
    '@opendatalabs/personal-server-ts-server',
    '@opendatalabs/personal-server-ts-mcp',
    '@hono/node-server',
    'hono',
  ];
  const nativeBanner = [
    'var _M=require("module"),_P=require("path"),_U=require("url"),_R=_M._resolveFilename;',
    // Shim for import.meta.url
    'if(typeof globalThis.__importMetaUrl==="undefined"){globalThis.__importMetaUrl=_U.pathToFileURL(__filename).href;}',
    // Patch require resolution for native modules.
    // pkg runs the bundle from a snapshot path, so native addons must be
    // resolved from dist/node_modules beside the executable.
    `var _NM=${JSON.stringify(nativeModulesList)};`,
    '_M._resolveFilename=function(r,p,m,o){',
    'if(_NM.includes(r)){var _np=_P.join(_P.dirname(process.execPath),"node_modules");',
    'try{return _R.call(this,r,p,m,Object.assign({},o||{},{paths:[_np]}));}catch(e){}}',
    'return _R.call(this,r,p,m,o);};',
  ].join('');

  // Create shim file for import.meta.url injection
  const shimPath = join(DIST, '_shim.js');
  writeFileSync(shimPath, `
    const { pathToFileURL } = require('url');
    globalThis.__importMetaUrl = pathToFileURL(__filename).href;
  `);

  // Use esbuild JavaScript API for reliable banner injection
  const esbuild = await import('esbuild');

  // Plugin to make native module requires invisible to pkg's static analysis.
  // pkg bundles any require() it finds statically. By using eval('require'),
  // we hide these from pkg so they're loaded from the real filesystem at runtime.
  const dynamicNativeRequirePlugin = {
    name: 'dynamic-native-require',
    setup(build) {
      // For each native module, intercept the require and replace with dynamic require
      for (const mod of nativeModulesList) {
        build.onResolve({ filter: new RegExp(`^${mod}$`) }, args => ({
          path: mod,
          namespace: 'dynamic-native',
        }));
      }
      build.onLoad({ filter: /.*/, namespace: 'dynamic-native' }, args => ({
        // eval('require') hides the require from pkg's static analysis
        contents: `module.exports = eval('require')(${JSON.stringify(args.path)});`,
        loader: 'js',
      }));
    }
  };

  // Plugin to inline require("../package.json") calls from @opendatalabs
  // packages at build time, so the runtime never needs to resolve that path
  // inside the pkg snapshot. Applies to all @opendatalabs packages (not just
  // personal-server-ts-server) to prevent MODULE_NOT_FOUND errors.
  const inlinePackageJsonPlugin = {
    name: 'inline-package-json',
    setup(build) {
      build.onLoad(
        { filter: /node_modules[\\/]@opendatalabs[\\/][^\\/]+[\\/]dist[\\/].*\.js$/ },
        async (args) => {
          const { readFileSync } = await import('fs');
          const { join, dirname } = await import('path');
          let contents = readFileSync(args.path, 'utf8');
          if (contents.includes('require("../package.json")')) {
            const pkgJsonPath = join(dirname(args.path), '..', 'package.json');
            const pkgJson = readFileSync(pkgJsonPath, 'utf8');
            contents = contents.replace(
              /require\("\.\.\/package\.json"\)/g,
              `(${pkgJson.trim()})`
            );
          }
          return { contents, loader: 'js' };
        }
      );
    }
  };

  await esbuild.build({
    entryPoints: [join(ROOT, 'index.js')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    external: runtimeExternalModules,
    plugins: [inlinePackageJsonPlugin, dynamicNativeRequirePlugin],
    banner: { js: nativeBanner },
    inject: [shimPath],
    define: {
      'import.meta.url': 'globalThis.__importMetaUrl',
    },
  });

  // Clean up shim file
  rmSync(shimPath, { force: true });

  // Step 2: Package with pkg
  const target = getPkgTarget();
  const outputName = getOutputName();
  const outputPath = join(DIST, outputName);

  log(`Building binary for target: ${target}`);
  exec(`pnpm exec pkg "${bundlePath}" -t ${target} -o "${outputPath}" --no-bytecode --public-packages '*' --public --options no-warnings`);

  // Clean up intermediate bundle
  rmSync(bundlePath, { force: true });

  // Copy the full production dependency tree beside the binary.
  // The pkg snapshot cannot host native addons, and the external runtime
  // packages we intentionally leave on disk need their transitive deps too.
  const dependencyPaths = listProductionDependencyPaths();

  for (const src of dependencyPaths) {
    const relative = src.slice(ROOT.length + 1);
    const dest = join(DIST, relative);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true, force: true });
  }

  // @opendatalabs/personal-server-ts-server publishes dist/scripts/ alongside
  // its runtime code, but that directory is the upstream package's own build
  // and CI verification tooling: bundle-verification.js and verify-bundle.js
  // resolve paths like `../../package-lock.json` relative to the *upstream*
  // repository root and import `typescript`, a devDependency we correctly do
  // not vendor. It is not reachable through any of the package's declared
  // `exports` (".", "./config", "./runtime", "./mcp/tee") and nothing in this
  // build imports it. Drop it before the import rewrite so it neither trips
  // assertImportsStayInsideDist nor ships an artifact with a repo-relative
  // import baked in. Remove this once upstream stops including it in `dist/`.
  const vendoredServerScripts = join(
    DIST,
    'node_modules',
    '@opendatalabs',
    'personal-server-ts-server',
    'dist',
    'scripts'
  );
  rmSync(vendoredServerScripts, { recursive: true, force: true });

  rewriteCopiedPackageImports();

  // Re-download the better-sqlite3 prebuilt binary for the pkg target Node version.
  // The local install compiles for the host Node.js, which may differ from the
  // Node.js version embedded in the pkg binary (e.g. local Node 20 vs pkg Node 22).
  //
  // Every copy is redownloaded, not just the one at the top of `dist`. The
  // hoisted install nests a second better-sqlite3 whenever a dependency pins a different major
  // -- personal-server-ts-server 1.16.1 pins 12.11.1 while this package
  // declares 13.x -- and the nested copy is the one its own code loads. Fixing
  // only the top-level copy left that nested addon compiled against the host
  // Node, and the packaged binary died on first database access with
  // `NODE_MODULE_VERSION 137 ... requires 127`. The build still succeeded,
  // because nothing in the build loads the addon.
  const pkgNodeMajor = target.match(/node(\d+)/)?.[1];
  // Run from each copy's own directory, so name the script rather than rely on a
  // PATH lookup that starts inside dist.
  const prebuildInstallBin = join(ROOT, 'node_modules', 'prebuild-install', 'bin.js');
  if (pkgNodeMajor) {
    for (const bsqlDist of findPackageCopies(join(DIST, 'node_modules'), 'better-sqlite3')) {
      const where = relative(DIST, bsqlDist);

      // 13.x ships Node-API prebuilds in `prebuilds/<platform>-<arch>.node` and
      // builds no `build/Release` at all. Node-API is ABI-stable across Node
      // versions, so those need no per-ABI download and there is nothing for
      // this step to do -- which is just as well, because 13.x publishes no
      // downloadable linux-x64 prebuild for any ABI.
      //
      // The 12.11.1 copy nested under personal-server-ts-server is the older
      // shape, compiled against the host Node by the install, and does need
      // redownloading for the pkg target's ABI.
      if (existsSync(join(bsqlDist, 'prebuilds'))) {
        log(`better-sqlite3 in ${where} ships Node-API prebuilds; no per-ABI download needed.`);
        continue;
      }

      log(`Downloading better-sqlite3 prebuilt for Node ${pkgNodeMajor} in ${where}...`);
      try {
        exec(`node "${prebuildInstallBin}" -r node -t ${pkgNodeMajor}.0.0 --platform ${PLATFORM} --arch ${ARCH}`, { cwd: bsqlDist });
      } catch (e) {
        log(`WARNING: prebuild-install failed, falling back to local build: ${e.message}`);
      }

      // A missing addon is only observable at runtime, on first database
      // access, long after this build reports success. Checking here keeps the
      // failure attached to the step that caused it.
      if (!existsSync(join(bsqlDist, 'build', 'Release', 'better_sqlite3.node'))) {
        throw new Error(
          `better-sqlite3 in ${where} has no build/Release/better_sqlite3.node after preparing it for Node ${pkgNodeMajor}.`
        );
      }
    }
  }

  // Last, so it sees the tree exactly as it will be bundled -- including the
  // addons the step above just downloaded.
  pruneUnsatisfiableAddons();

  log('Build complete!');
  log(`Output: ${DIST}`);

  const files = readdirSync(DIST);
  log('Contents:');
  for (const file of files) {
    const stat = statSync(join(DIST, file));
    const size = stat.isDirectory()
      ? 'dir'
      : `${(stat.size / 1024 / 1024).toFixed(1)}MB`;
    log(`  ${file} (${size})`);
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  build().catch(err => {
    console.error('Build failed:', err);
    process.exit(1);
  });
}
