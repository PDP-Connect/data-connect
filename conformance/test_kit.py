# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0

import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
from shlex import quote
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
from threading import Thread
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


class ForeignResourceHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()

    def log_message(self, *_):
        pass


@unittest.skipUnless(sys.platform == "linux", "launcher checks Linux listeners")
class LauncherTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        self.launch = root / "conformance/launch"
        self.launch.parent.mkdir()
        shutil.copy2(KIT / "launch", self.launch)
        (root / "node_modules").mkdir()
        (root / "reference-implementation/server").mkdir(parents=True)
        (root / "reference-implementation/server/index.ts").touch()
        self.bin = root / "bin"
        self.bin.mkdir()
        self.state = root / "state"
        self.state.mkdir()

    def run_launcher(self, *, verb="restart", foreign_port=None, resource_status=200, exit_after_resource=False):
        with socket.socket() as authorization, socket.socket() as resource:
            authorization.bind(("127.0.0.1", 0))
            resource.bind(("127.0.0.1", 0))
            as_port = authorization.getsockname()[1]
            rs_port = foreign_port or resource.getsockname()[1]
        (self.state / "launch.env").write_text(
            f"AS_PORT={as_port}\nRS_PORT={rs_port}\nOWNER_PASSWORD=fixture-password\n"
        )
        node = self.bin / "node"
        node.write_text(f"""#!{sys.executable}
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from select import select

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        is_resource = self.server.server_port == {rs_port}
        self.send_response({resource_status} if is_resource else 200)
        self.end_headers()
        metadata = {{"issuer": "http://127.0.0.1:{as_port}"}}
        if is_resource and {resource_status} == 200:
            metadata = {{"resource": "http://localhost:{rs_port}", "authorization_servers": [metadata["issuer"]]}}
        self.wfile.write(json.dumps(metadata).encode())

servers = [HTTPServer(("127.0.0.1", {as_port}), Handler)]
if {foreign_port is None}:
    servers.append(HTTPServer(("127.0.0.1", {rs_port}), Handler))
while True:
    for server in select(servers, [], [])[0]:
        server.handle_request()
        if {exit_after_resource} and server.server_port == {rs_port}:
            raise SystemExit
""")
        node.chmod(0o755)
        if exit_after_resource:
            # Give curl the child's real response, then make the exit observable
            # before the launcher can consume that response.
            curl = self.bin / "curl"
            curl.write_text(f"""#!/usr/bin/env bash
{quote(shutil.which("curl"))} "$@"
status=$?
if [[ "${{@: -1}}" == */.well-known/oauth-protected-resource && "$status" == 0 ]]; then
  pid=$(cat {quote(str(self.state / "server.pid"))})
  while kill -0 "$pid" 2>/dev/null; do sleep 0.01; done
fi
exit "$status"
""")
            curl.chmod(0o755)
        self.addCleanup(self.stop_fixture)
        return subprocess.run(
            [str(self.launch), verb, "--state", str(self.state)],
            env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}"},
            capture_output=True, text=True, timeout=10,
        )

    def stop_fixture(self):
        pidfile = self.state / "server.pid"
        if pidfile.exists():
            try:
                os.killpg(int(pidfile.read_text()), signal.SIGTERM)
            except ProcessLookupError:
                pass

    def test_reused_state_refuses_foreign_resource_listener(self):
        with HTTPServer(("127.0.0.1", 0), ForeignResourceHandler) as foreign:
            thread = Thread(target=foreign.serve_forever)
            thread.start()
            try:
                port = foreign.server_port
                result = self.run_launcher(verb="up", foreign_port=port)
                self.assertNotIn("ready after", result.stderr)
                self.assertEqual(result.returncode, 70, result.stderr)
                self.assertIn(f"port {port}", result.stderr)
                self.assertEqual(result.stdout, "")
            finally:
                foreign.shutdown()
                thread.join()

    def test_refuses_child_that_exits_after_binding(self):
        result = self.run_launcher(exit_after_resource=True)
        self.assertEqual(result.returncode, 70, result.stderr)
        self.assertIn("server exited", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_rejects_resource_http_error(self):
        result = self.run_launcher(resource_status=503)
        self.assertEqual(result.returncode, 70, result.stderr)
        self.assertIn("protected resource discovery", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_accepts_child_owned_discovery(self):
        result = self.run_launcher()
        self.assertEqual(result.returncode, 0, result.stderr)
        ready = json.loads(result.stdout)
        self.assertEqual(ready["state"], "ready")
        self.assertEqual(ready["servingInstance"], "pid:" + (self.state / "server.pid").read_text().strip())


if __name__ == "__main__":
    unittest.main()
