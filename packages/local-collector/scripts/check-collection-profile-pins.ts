// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface PublishedProfile {
  readonly connector_key: string;
  readonly latest?: { readonly digest: string; readonly version: string };
}

interface BuiltInProfile {
  readonly connectorKey: string;
  readonly digest: string;
  readonly version: string;
}

export interface ProfileCheck {
  readonly key: string;
  readonly builtInVersion: string | null;
  readonly publishedVersion: string | null;
  readonly status: "current" | "newer" | "not_listed" | "outdated" | "digest_mismatch" | "unpinned";
}

/** The catalogue and the generated pins use numeric, dotted release versions. */
function versionParts(version: string): number[] {
  const parts = /^\d+(?:\.\d+)*$/.test(version) ? version.split(".").map(Number) : [];
  if (parts.length === 0 || !parts.every(Number.isSafeInteger)) {
    throw new Error(`Cannot compare collection profile version ${JSON.stringify(version)}: only released versions (1.2.3) can be compared.`);
  }
  return parts;
}

function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return Math.sign(delta);
  }
  return 0;
}

export function checkCollectionProfilePins(
  keys: readonly string[],
  pins: readonly BuiltInProfile[],
  catalogue: readonly PublishedProfile[]
): { readonly rows: readonly ProfileCheck[]; readonly exitCode: 0 | 1 } {
  const builtIn = new Map(pins.map((pin) => [pin.connectorKey, pin]));
  const published = new Map(catalogue.map((entry) => [entry.connector_key, entry.latest]));
  const rows = keys.map((key): ProfileCheck => {
    const pin = builtIn.get(key);
    const latest = published.get(key);
    const status = (() => {
      if (!latest) return "not_listed";
      versionParts(latest.version);
      if (!pin) return "unpinned";
      const comparison = compareVersions(pin.version, latest.version);
      if (comparison < 0) return "outdated";
      if (comparison > 0) return "newer";
      return pin.digest === latest.digest ? "current" : "digest_mismatch";
    })();
    return { key, builtInVersion: pin?.version ?? null, publishedVersion: latest?.version ?? null, status };
  });
  return {
    rows,
    exitCode: rows.some(({ status }) => status === "outdated" || status === "digest_mismatch" || status === "unpinned") ? 1 : 0,
  };
}

/** The check path reads only the catalogue and reports; it never resolves artifacts or writes pins. */
export async function runCollectionProfileCheck(
  keys: readonly string[],
  pins: readonly BuiltInProfile[],
  readCatalogue: () => Promise<readonly PublishedProfile[]>,
  print: (line: string) => void,
  printError: (line: string) => void
): Promise<0 | 1 | 2> {
  let catalogue: readonly PublishedProfile[];
  try {
    catalogue = await readCatalogue();
  } catch {
    printError("Could not check built-in collection profiles: could not read the published collection profile catalogue.");
    return 2;
  }
  let result: ReturnType<typeof checkCollectionProfilePins>;
  try {
    result = checkCollectionProfilePins(keys, pins, catalogue);
  } catch (error) {
    printError(error instanceof Error ? error.message : String(error));
    return 2;
  }
  for (const row of result.rows) {
    print(`${row.key}: built-in ${row.builtInVersion ?? "not pinned"}, published ${row.publishedVersion ?? "not listed"} (${row.status})`);
  }
  if (result.exitCode === 1) {
    print("To refresh built-in collection profile pins, run: pnpm --dir packages/local-collector run pin:collection-profiles");
  }
  return result.exitCode;
}
