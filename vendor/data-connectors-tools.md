The current installer core, `@opendatalabs/data-connectors-tools`, is packed
from `PDP-Connect/data-connectors` at `708a6cc17d6821fad222a652084f2bc270c40052`
with `npm pack --ignore-scripts`. The package has no install or build scripts,
so the packed files are the same files a git install of that commit produced.

It is vendored so installs need no git or network fetch and run no package
scripts. Keep the source commit in the tarball filename when updating it, and
update `DATA_CONNECTORS_MAIN_ANCESTOR` and the integrity in
`scripts/resolve-connectors.test.mjs`.

`patches/@opendatalabs__data-connectors-tools.patch` ports the installer's
archive reader (`tar-stream.mjs`) from tar 7 to tar 8 at install time, and
`pnpm-workspace.yaml` raises its tar range to match. The tarball itself stays
unchanged. The same patch applies to the legacy installer, whose reader is
identical. Send the port to `PDP-Connect/data-connectors`; once a vendored build
has it, delete the patch and the override.
