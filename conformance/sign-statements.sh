#!/usr/bin/env bash
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
#
# Sign DataConnect's statements for a finished run and check them with the suite's own screening.
#
#   PDPP_SUITE_DIR=/path/to/pdpp/packages/conformance-suite \
#     conformance/sign-statements.sh --run RUNDIR [--dry-run] [--accept-all] [--hold ID,ID] [--out DIR]
#
# RUNDIR holds the run's subject-pins.json and assessment.json. For a run in CI, put the downloaded assessment.json in an
# empty folder and write the pins of the measured commit beside it with the suite's `pins` command (see v3/README.md).
# The key is created on first use under ~/.config/pdpp-conformance (mode 0600) and never leaves this machine.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
suite=${PDPP_SUITE_DIR:?set PDPP_SUITE_DIR to packages/conformance-suite of the PDPP checkout that measured the run}
# The suite's own loader reads its TypeScript.
cd "$suite"
exec node --import tsx "$here/scripts/sign-statements.mjs" "$@"
