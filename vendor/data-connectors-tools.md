The current installer core, `@opendatalabs/data-connectors-tools`, is packed
from `PDP-Connect/data-connectors` at `708a6cc17d6821fad222a652084f2bc270c40052`
with `npm pack --ignore-scripts`. The package has no install or build scripts,
so the packed files are the same files a git install of that commit produced.

It is vendored so installs need no git or network fetch and run no package
scripts. Keep the source commit in the tarball filename when updating it, and
update `DATA_CONNECTORS_MAIN_ANCESTOR` and the integrity in
`scripts/resolve-connectors.test.mjs`.

`data-connectors-tools-tar-8.patch` ports the archive reader
(`tar-stream.mjs`) to tar 8. pnpm applies it to this package and to the legacy
installer, whose reader is the same file. The desktop app installs its own copy
of this package: `scripts/ensure-reference-stack.js` takes the patch along and
stops when that copy cannot read an archive. Drop the patch and the matching
override in `pnpm-workspace.yaml` when both tarballs are packed from commits
that use tar 8.
