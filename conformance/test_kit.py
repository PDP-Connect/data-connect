# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0

import hashlib
import json
import os
from pathlib import Path
from shlex import quote
import shutil
import subprocess
import tempfile
import unittest

KIT = Path(__file__).resolve().parent
SUITE_LOCK = """lockfileVersion: '9.0'
importers:
  packages/conformance-suite:
    devDependencies:
      tsx: {specifier: 4.0.0, version: 4.0.0}
  reference-implementation: {}
packages:
  tsx@4.0.0: {}
snapshots:
  tsx@4.0.0: {}
"""
SUITE_INSTALL = SUITE_LOCK.replace("  reference-implementation: {}\n", "")
PRODUCT_LOCK = "lockfileVersion: '9.0'\nimporters:\n  reference-implementation: {}\n"


def git(repo, *args):
    return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()


def commit(repo, *paths):
    git(repo, "add", "--", *paths)
    git(repo, "-c", "commit.gpgsign=false", "-c", "user.name=Fixture",
        "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null",
        "commit", "-qm", "Fixture")
    return git(repo, "rev-parse", "HEAD")


class KitTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.product = self.root / "product"
        self.suite = self.root / "suite"
        self.suite_package = self.suite / "packages/conformance-suite"
        self.kit = self.product / "conformance"
        self.out = self.root / "output"
        self.suite_lock = self.suite / "node_modules/.pnpm/lock.yaml"
        for repo in (self.product, self.suite):
            (repo / "node_modules/.pnpm").mkdir(parents=True)
            lock = PRODUCT_LOCK if repo == self.product else SUITE_LOCK
            installed_lock = PRODUCT_LOCK if repo == self.product else SUITE_INSTALL
            (repo / "node_modules/.pnpm/lock.yaml").write_text(installed_lock)
            (repo / "pnpm-lock.yaml").write_text(lock)
            (repo / ".gitignore").write_text("node_modules/\n")
            git(repo, "init", "-q")
        (self.suite_package / "src").mkdir(parents=True)
        (self.suite_package / "src/cli.ts").write_text("")
        self.tsx_link = self.suite_package / "node_modules/tsx"
        self.tsx_link.parent.mkdir()
        self.tsx = self.suite / "node_modules/.pnpm/tsx@4.0.0/node_modules/tsx"
        self.tsx.mkdir(parents=True)
        self.tsx_link.symlink_to(self.tsx, target_is_directory=True)
        (self.tsx / "package.json").write_text('{"name":"tsx","version":"4.0.0"}')
        (self.tsx / "index.js").write_text("")
        suite_head = commit(self.suite, ".gitignore", "pnpm-lock.yaml", "packages/conformance-suite/src/cli.ts")

        product_head = commit(self.product, ".gitignore", "pnpm-lock.yaml")
        shutil.copytree(KIT, self.kit, ignore=shutil.ignore_patterns("measured", "test_kit.py"))
        (self.kit / "suite.env").write_text(
            f"PDPP_SUITE_COMMIT={suite_head}\nPDPP_PRODUCT_COMMIT={product_head}\n"
        )

        # The fixture launcher executes the real readiness formatter. Its private env
        # response supplies synthetic values to the real compatibility runner.
        launch = self.kit / "launch"
        script = launch.read_text()
        ready = script[script.index("ready_object()"):script.index('\ncase "$verb" in\n  up)')]
        self.values = {
            "OWNER_PASSWORD": "fixture-password-d437c",
            "OWNER_TOKEN": "fixture-token-16af3",
            "CONNECTOR_ID": "fixture-connector-695a8",
        }
        ready_script = self.root / "ready.sh"
        ready_script.write_text(ready)
        launch.write_text(f"""#!/usr/bin/env bash
set -eu
repo={quote(str(self.product))}
state=$3
AS_PORT=31001
RS_PORT=31002
load_env() {{ :; }}
source {quote(str(ready_script))}
case "$1" in
  up) mkdir -p "$state"; printf '12345\\n' > "$state/server.pid"; ready_object ;;
  env) printf '%s\\n' '{json.dumps(self.values)}' ;;
  down) printf '{{"state":"stopped"}}\\n' ;;
esac
""")
        commit(self.product, "conformance")

    def run_kit(self, mode="kit"):
        return subprocess.run(
            ["bash", str(self.kit / "run.sh"), "--suite", str(self.suite_package),
             "--out", str(self.out)],
            env={**os.environ, "PDPP_CONFORMANCE_SUITE_RESOURCES": mode},
            capture_output=True, text=True, timeout=15,
        )

    def test_refuses_stale_install(self):
        self.suite_lock.write_text(SUITE_INSTALL.replace("4.0.0", "4.0.1"))
        result = self.run_kit()
        self.assertEqual(result.returncode, 64, result.stderr)
        self.assertIn("lock", result.stderr)
        self.assertFalse((self.out / "launch-up.json").exists())

    def test_refuses_escaping_dependency_symlink(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "index.js").write_text("")
        self.tsx_link.unlink()
        self.tsx_link.symlink_to(outside, target_is_directory=True)
        result = self.run_kit()
        self.assertEqual(result.returncode, 64, result.stderr)
        self.assertIn("symlink", result.stderr)
        self.assertFalse((self.out / "launch-up.json").exists())

    def test_refuses_wrong_installed_package_version(self):
        (self.tsx / "package.json").write_text('{"name":"tsx","version":"4.0.1"}')
        result = self.run_kit()
        self.assertEqual(result.returncode, 64, result.stderr)
        self.assertIn("installed dependency does not match lockfile", result.stderr)
        self.assertFalse((self.out / "launch-up.json").exists())

    def test_records_install_identity(self):
        result = self.run_kit()
        self.assertEqual(result.returncode, 0, result.stderr)
        provenance = json.loads((self.out / "build-provenance.json").read_text())
        for part, lock, installed in (
            ("product", PRODUCT_LOCK, PRODUCT_LOCK),
            ("suite", SUITE_LOCK, SUITE_INSTALL),
        ):
            self.assertEqual(provenance["dependencies"][part], {
                "lockfileSha256": hashlib.sha256(lock.encode()).hexdigest(),
                "installedLockfileSha256": hashlib.sha256(installed.encode()).hexdigest(),
            })

    def test_retained_launcher_output_contains_names_only(self):
        result = self.run_kit()
        self.assertEqual(result.returncode, 0, result.stderr)
        for path in self.out.glob("launch-*"):
            for value in self.values.values():
                self.assertNotIn(value, path.read_text(), path.name)
        launch = json.loads((self.out / "launch-up.json").read_text())
        self.assertCountEqual(launch["env"]["credentialVariableNames"], self.values)
        self.assertNotIn("credentials", launch["env"])
        self.assertFalse((self.out / "target-run.json").exists())

    def test_launcher_resource_address(self):
        expected = {"kit": "127.0.0.1", "suite": "localhost"}
        for mode, host in expected.items():
            with self.subTest(mode=mode):
                self.out = self.root / f"output-{mode}"
                result = self.run_kit(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                launch = json.loads((self.out / "launch-up.json").read_text())
                self.assertEqual(launch["env"]["RS_URL"], f"http://{host}:31002")


if __name__ == "__main__":
    unittest.main()
