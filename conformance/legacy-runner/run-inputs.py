# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0

"""Check the local pnpm installs used by the fixture run and write their provenance."""

import hashlib
import json
import os
from pathlib import Path
import sys

import yaml


def refuse(reason):
    sys.exit(f"Identity refusal: {reason}")


def check_symlinks(root):
    def fail(error):
        raise error

    for directory, dirs, files in os.walk(root, onerror=fail):
        if Path(directory) == root and ".git" in dirs:
            dirs.remove(".git")
        for name in dirs + files:
            path = Path(directory, name)
            if not path.is_symlink():
                continue
            target = Path(os.path.abspath(path.parent / path.readlink()))
            if not target.is_relative_to(root) or not path.resolve().is_relative_to(root):
                refuse(f"symlink leaves its checkout: {path}")


def read_lockfile(raw):
    # pnpm may prepend a separate document for the pinned package manager.
    return list(yaml.load_all(raw, Loader=yaml.CSafeLoader))[-1]


def dependencies(root, entry):
    lockfile = root / "pnpm-lock.yaml"
    installed_lockfile = root / "node_modules/.pnpm/lock.yaml"
    wanted_raw = lockfile.read_bytes()
    installed_raw = installed_lockfile.read_bytes()
    wanted = read_lockfile(wanted_raw)
    installed = read_lockfile(installed_raw)
    if entry not in installed["importers"]:
        refuse(f"{installed_lockfile} does not include the {entry} importer")
    if entry == "reference-implementation":
        matches = installed == wanted
    else:
        # A filtered suite install omits unrelated importers and packages.
        sections = ("importers", "packages", "snapshots")
        matches = (
            {k: v for k, v in installed.items() if k not in sections}
            == {k: v for k, v in wanted.items() if k not in sections}
            and all(
                key in wanted.get(section, {}) and wanted[section][key] == value
                for section in sections
                for key, value in installed.get(section, {}).items()
            )
        )
    if not matches:
        refuse(f"{installed_lockfile} does not match {lockfile}")
    # The current lockfile can survive missing or redirected importer links.
    for importer, spec in installed["importers"].items():
        for group in ("dependencies", "devDependencies", "optionalDependencies"):
            for name, pin in spec.get(group, {}).items():
                package = root / importer / "node_modules" / name
                package_json = package / "package.json"
                if group == "optionalDependencies" and not package.exists():
                    continue
                if not package_json.is_file():
                    refuse(f"installed dependency from lockfile is missing: {package}")
                version = pin["version"]
                if version.startswith("link:"):
                    if package.resolve() != (root / importer / version[5:]).resolve():
                        refuse(f"installed workspace link does not match lockfile: {package}")
                    continue
                snapshot = f"{name}@{version}"
                if snapshot not in installed.get("snapshots", {}):
                    snapshot = version  # A dependency alias names its package in the pin.
                if snapshot not in installed.get("snapshots", {}):
                    refuse(f"installed lockfile has no resolution for {package}")
                package_key = snapshot.split("(", 1)[0]
                expected_name, expected_version = package_key.rsplit("@", 1)
                expected_version = installed["packages"][package_key].get("version", expected_version)
                actual = json.loads(package_json.read_bytes())
                if (actual["name"], actual["version"]) != (expected_name, expected_version):
                    refuse(f"installed dependency does not match lockfile: {package}")
    return {
        "lockfileSha256": hashlib.sha256(wanted_raw).hexdigest(),
        "installedLockfileSha256": hashlib.sha256(installed_raw).hexdigest(),
    }


def main():
    product, suite, *provenance = sys.argv[1:]
    product, suite = Path(product), Path(suite)
    try:
        check_symlinks(product)
        check_symlinks(suite)
        if provenance:
            out, kit_commit, product_commit, suite_commit = provenance
            record = {
                "kitCommit": kit_commit,
                "productCommit": product_commit,
                "suiteCommit": suite_commit,
                "dependencies": {
                    "product": dependencies(product, "reference-implementation"),
                    "suite": dependencies(suite, "packages/conformance-suite"),
                },
            }
            Path(out, "build-provenance.json").write_text(json.dumps(record, indent=2) + "\n")
    except (OSError, ValueError, TypeError, KeyError, IndexError, RuntimeError, yaml.YAMLError) as error:
        refuse(f"could not verify the installed inputs: {error}")


if __name__ == "__main__":
    main()
