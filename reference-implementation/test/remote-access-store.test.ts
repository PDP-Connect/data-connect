// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `createRemoteAccessConfigStore` persists `RemoteAccessConfig` to
 * `remote-access.json` under a given data directory. This is the file the
 * Tauri desktop supervisor also reads/writes at `PDPP_DATA_DIR` (see
 * `src-tauri/src/remote_access.rs`), so this store is the single persisted
 * source of truth for both the HTTP routes and the desktop restart path.
 */

import assert from "node:assert/strict";
import { link, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ngrokDurableAddress,
  offRemoteAccessConfig,
  originIsKnowableFromConfig,
  type RemoteAccessConfig,
} from "../server/remote-access-config.ts";
import { createRemoteAccessConfigStore } from "../server/remote-access-store.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "remote-access-store-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("load returns the off config when no file exists yet", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    assert.deepEqual(await store.load(), offRemoteAccessConfig());
  });
});

test("save persists a valid public_url config and load reads it back", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const config: RemoteAccessConfig = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "https://vault.example.com",
        PDPP_TRUSTED_HOSTS: "vault.example.com",
        PDPP_TRUSTED_PROXIES: "",
      },
      posture: "public_url",
      provider: "user_supplied_origin",
      console_port: 4310,
    };

    const saved = await store.save(config);
    assert.deepEqual(saved, config);
    assert.deepEqual(await store.load(), config);

    const onDisk = JSON.parse(await readFile(join(dir, "remote-access.json"), "utf8"));
    assert.deepEqual(onDisk, config);
  });
});

test("save persists a config without a pinned port as console_port: null", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const config: RemoteAccessConfig = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "https://vault.example.com",
        PDPP_TRUSTED_HOSTS: "vault.example.com",
        PDPP_TRUSTED_PROXIES: "",
      },
      posture: "public_url",
      provider: "user_supplied_origin",
    };

    const saved = await store.save(config);
    assert.equal(saved.console_port, null);
    assert.equal((await store.load()).console_port, null);
  });
});

test("a pinned port is kept while remote access is off, and clearing it is kept too", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    await store.save({ ...offRemoteAccessConfig(), console_port: 7700 });
    assert.deepEqual(await store.load(), { ...offRemoteAccessConfig(), console_port: 7700 });
    await store.save(offRemoteAccessConfig());
    assert.equal((await store.load()).console_port, null);
  });
});

test("save replaces the file as a whole, so a stop halfway cannot damage the earlier settings", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    await writeFile(join(dir, "remote-access.json"), "earlier settings");
    // A second name for the earlier file: a write into that file would show here.
    await link(join(dir, "remote-access.json"), join(dir, "earlier.json"));
    await store.save(offRemoteAccessConfig());
    assert.equal(await readFile(join(dir, "earlier.json"), "utf8"), "earlier settings");
    assert.deepEqual(await store.load(), offRemoteAccessConfig());
    assert.deepEqual((await readdir(dir)).sort(), ["earlier.json", "remote-access.json"]);
  });
});

test("save rejects a config that fails validation and does not write the file", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const invalid: RemoteAccessConfig = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "http://vault.example.com",
        PDPP_TRUSTED_HOSTS: "vault.example.com",
        PDPP_TRUSTED_PROXIES: "",
      },
      posture: "public_url",
      provider: "user_supplied_origin",
    };

    await assert.rejects(store.save(invalid), /HTTPS/);
    await assert.rejects(readFile(join(dir, "remote-access.json"), "utf8"));
  });
});

test("save rejects an ngrok config with no endpoint mode", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const config = {
      fields: offRemoteAccessConfig().fields,
      posture: "public_url",
      provider: "ngrok",
    } as unknown as RemoteAccessConfig;

    await assert.rejects(store.save(config), /endpoint mode/);
  });
});

test("save persists a valid ngrok config with empty reachability fields", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const config: RemoteAccessConfig = {
      fields: offRemoteAccessConfig().fields,
      ngrok: { endpoint_mode: "https_edge_termination", reserved_domain: null },
      posture: "public_url",
      provider: "ngrok",
    };

    const saved = await store.save(config);
    assert.equal(saved.provider, "ngrok");
    assert.equal(saved.fields.PDPP_REFERENCE_ORIGIN, null);

    const loaded = await store.load();
    assert.deepEqual(loaded, saved);
  });
});

test("load reads back a tunnel_error the Tauri supervisor wrote to the same file", async () => {
  // Simulates `apply_ngrok_tunnel_outcome` (src-tauri/src/unified.rs) writing
  // a failed tunnel start directly to remote-access.json -- the store must
  // read that field back rather than silently dropping it as unknown.
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const { writeFile } = await import("node:fs/promises");
    const config: RemoteAccessConfig = {
      fields: offRemoteAccessConfig().fields,
      ngrok: { endpoint_mode: "tls_passthrough", reserved_domain: null },
      posture: "public_url",
      provider: "ngrok",
      tunnel_error: "ngrok TLS endpoint failed: ERR_NGROK_312",
    };
    await writeFile(join(dir, "remote-access.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const loaded = await store.load();
    assert.equal(loaded.tunnel_error, "ngrok TLS endpoint failed: ERR_NGROK_312");
  });
});

test("save drops a stale tunnel_error when the owner submits a fresh ngrok config", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const { writeFile } = await import("node:fs/promises");
    const failed: RemoteAccessConfig = {
      fields: offRemoteAccessConfig().fields,
      ngrok: { endpoint_mode: "tls_passthrough", reserved_domain: null },
      posture: "public_url",
      provider: "ngrok",
      tunnel_error: "ngrok TLS endpoint failed: ERR_NGROK_312",
    };
    await writeFile(join(dir, "remote-access.json"), `${JSON.stringify(failed, null, 2)}\n`, "utf8");

    const resubmitted: RemoteAccessConfig = {
      fields: offRemoteAccessConfig().fields,
      ngrok: { endpoint_mode: "https_edge_termination", reserved_domain: null },
      posture: "public_url",
      provider: "ngrok",
    };
    const saved = await store.save(resubmitted);
    assert.equal(saved.tunnel_error, null);
    assert.equal((await store.load()).tunnel_error, null);
  });
});

test("origin_can_be_configured_up_front_by_a_durable_address: a dev-domain origin the Tauri supervisor already wrote round-trips through load without error", async () => {
  // Confirmed live, 2026-09-19: with a configured ngrok dev domain, the
  // origin is known BEFORE the tunnel starts, so `apply_ngrok_tunnel_outcome`
  // (`src-tauri/src/unified.rs`) can populate `PDPP_REFERENCE_ORIGIN` and
  // `PDPP_TRUSTED_HOSTS` up front. A prior version of `validateNgrokConfig`
  // treated ANY non-empty origin as invalid -- a rule that only held in the
  // random-hostname era, where the origin was genuinely unknowable before
  // tunnel start. That rule rejected this exact file, the owner's settings
  // page crashed, and the still-live tunnel was torn down by the resulting
  // bootstrap failure (`cleanup_managed_stack_on_error` in unified.rs).
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const { writeFile } = await import("node:fs/promises");
    const withDevDomainOrigin: RemoteAccessConfig = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "https://moderately-worthy-tetra.ngrok-free.app",
        PDPP_TRUSTED_HOSTS: "moderately-worthy-tetra.ngrok-free.app",
        PDPP_TRUSTED_PROXIES: "",
      },
      ngrok: {
        endpoint_mode: "https_edge_termination",
        reserved_domain: "moderately-worthy-tetra.ngrok-free.app",
      },
      posture: "public_url",
      provider: "ngrok",
    };
    await writeFile(join(dir, "remote-access.json"), `${JSON.stringify(withDevDomainOrigin, null, 2)}\n`, "utf8");

    const loaded = await store.load();
    assert.equal(loaded.fields.PDPP_REFERENCE_ORIGIN, "https://moderately-worthy-tetra.ngrok-free.app");
    assert.equal(loaded.fields.PDPP_TRUSTED_HOSTS, "moderately-worthy-tetra.ngrok-free.app");
  });
});

test("save also accepts an ngrok config the owner submits with a durable-address origin already filled in", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const config: RemoteAccessConfig = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "https://moderately-worthy-tetra.ngrok-free.app",
        PDPP_TRUSTED_HOSTS: "moderately-worthy-tetra.ngrok-free.app",
        PDPP_TRUSTED_PROXIES: "",
      },
      ngrok: {
        endpoint_mode: "https_edge_termination",
        reserved_domain: "moderately-worthy-tetra.ngrok-free.app",
      },
      posture: "public_url",
      provider: "ngrok",
    };

    const saved = await store.save(config);
    assert.equal(saved.fields.PDPP_REFERENCE_ORIGIN, "https://moderately-worthy-tetra.ngrok-free.app");
  });
});

test("save still rejects a durable-address origin whose trusted hosts do not match its own host", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const config: RemoteAccessConfig = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "https://moderately-worthy-tetra.ngrok-free.app",
        PDPP_TRUSTED_HOSTS: "some-other-host.example.com",
        PDPP_TRUSTED_PROXIES: "",
      },
      ngrok: { endpoint_mode: "https_edge_termination", reserved_domain: "moderately-worthy-tetra.ngrok-free.app" },
      posture: "public_url",
      provider: "ngrok",
    };

    await assert.rejects(store.save(config), /PDPP_TRUSTED_HOSTS must contain the origin host/);
  });
});

test("save rejects an origin an ngrok config claims when no domain is configured to back it", async () => {
  // The fail-closed contrast to the durable-address case above: without a
  // configured domain, the origin is NOT knowable from config
  // (`ngrokDurableAddress` reports `auth_insufficient`), so a value here is
  // untrusted, not a legitimate early write -- this must keep failing the
  // same way it did before this fix, or the random-hostname path (still the
  // majority case for owners who have not pasted their dev domain) would
  // start silently trusting values nothing vouches for.
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const config: RemoteAccessConfig = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "https://some-random-hostname.ngrok-free.app",
        PDPP_TRUSTED_HOSTS: "some-random-hostname.ngrok-free.app",
        PDPP_TRUSTED_PROXIES: "",
      },
      ngrok: { endpoint_mode: "https_edge_termination", reserved_domain: null },
      posture: "public_url",
      provider: "ngrok",
    };

    await assert.rejects(store.save(config), /PDPP_REFERENCE_ORIGIN must be empty until ngrok reports an origin/);
  });
});

test("originIsKnowableFromConfig expresses the three real addressing cases", () => {
  // Same three data points the Rust tests
  // (origin_addressing_case_* in src-tauri/src/remote_access.rs) verify,
  // checked here against the exact single rule `validateNgrokConfig` calls:
  // user_supplied_origin always knows its origin despite having no
  // durable-address concept at all (`not_applicable`); ngrok with a
  // configured domain knows it up front (`available`); ngrok without one
  // does not (`auth_insufficient`).
  assert.equal(originIsKnowableFromConfig({ kind: "not_applicable" }), true);
  assert.equal(
    originIsKnowableFromConfig({ kind: "available", address: "moderately-worthy-tetra.ngrok-free.app" }),
    true
  );
  assert.equal(
    originIsKnowableFromConfig(ngrokDurableAddress(null)),
    false
  );
});

test("ngrokDurableAddress reports available with the configured domain, or a concrete next step without one", () => {
  assert.deepEqual(ngrokDurableAddress("moderately-worthy-tetra.ngrok-free.app"), {
    kind: "available",
    address: "moderately-worthy-tetra.ngrok-free.app",
  });
  const insufficient = ngrokDurableAddress(null);
  assert.equal(insufficient.kind, "auth_insufficient");
  if (insufficient.kind === "auth_insufficient") {
    assert.match(insufficient.reason, /dashboard\.ngrok\.com\/domains/);
  }
});

test("load surfaces a corrupted file as an error rather than a silent off default", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "remote-access.json"), "not json", "utf8");
    await assert.rejects(store.load(), /Failed to parse/);
  });
});

// The supervisor writes `origin_verified` into the same file
// (`record_origin_verification` in src-tauri/src/unified.rs). This is the
// exact JSON its serialization test pins
// (`an_origin_verification_serializes_in_the_shape_the_console_reads`).
const SUPERVISOR_OBSERVATION = {
  origin: "https://vault.example.com",
  checked_at: 1_000,
  stale_after: 150,
  outcome: { kind: "reaches_something_else", status: 404 },
  binding: {
    kind: "owner_maintained",
    where_to_set: "the dashboard",
    action_url: "https://dash.example.com/tunnels",
  },
  agent: "running",
};

const CLOUDFLARE_ON_DISK = {
  posture: "public_url",
  provider: "cloudflare_tunnel",
  fields: {
    PDPP_BIND_HOST: "127.0.0.1",
    PDPP_REFERENCE_ORIGIN: "https://vault.example.com",
    PDPP_TRUSTED_HOSTS: "vault.example.com",
    PDPP_TRUSTED_PROXIES: "",
  },
  cloudflare_tunnel: { hostname: "vault.example.com" },
};

test("load returns the supervisor's origin observation so the console can show it", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "remote-access.json"),
      JSON.stringify({ ...CLOUDFLARE_ON_DISK, origin_verified: SUPERVISOR_OBSERVATION })
    );
    const loaded = await createRemoteAccessConfigStore(dir).load();
    assert.deepEqual(loaded.origin_verified, SUPERVISOR_OBSERVATION);
  });
});

test("load reads a binding without a link, as the previous build wrote it, as having none", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "remote-access.json"),
      JSON.stringify({
        ...CLOUDFLARE_ON_DISK,
        origin_verified: {
          ...SUPERVISOR_OBSERVATION,
          binding: { kind: "owner_maintained", where_to_set: "the dashboard" },
        },
      })
    );
    const loaded = await createRemoteAccessConfigStore(dir).load();
    assert.deepEqual(loaded.origin_verified?.binding, {
      kind: "owner_maintained",
      where_to_set: "the dashboard",
      action_url: null,
    });
  });
});

test("load drops a link that is not https instead of rendering it", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "remote-access.json"),
      JSON.stringify({
        ...CLOUDFLARE_ON_DISK,
        origin_verified: {
          ...SUPERVISOR_OBSERVATION,
          binding: { kind: "owner_maintained", where_to_set: "the dashboard", action_url: "javascript:alert(1)" },
        },
      })
    );
    const loaded = await createRemoteAccessConfigStore(dir).load();
    assert.deepEqual(loaded.origin_verified?.binding, {
      kind: "owner_maintained",
      where_to_set: "the dashboard",
      action_url: null,
    });
  });
});

test("load drops an observation in an older shape instead of guessing at it", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "remote-access.json"),
      JSON.stringify({
        ...CLOUDFLARE_ON_DISK,
        origin_verified: { origin: "https://vault.example.com", checked_at: 1_000, reachable: true },
      })
    );
    const loaded = await createRemoteAccessConfigStore(dir).load();
    assert.equal(loaded.origin_verified, undefined);
    assert.equal(loaded.fields.PDPP_REFERENCE_ORIGIN, "https://vault.example.com");
  });
});

test("save never persists an observation that arrived in a request", async () => {
  await withTempDir(async (dir) => {
    const store = createRemoteAccessConfigStore(dir);
    const forged = {
      fields: {
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_REFERENCE_ORIGIN: "https://vault.example.com",
        PDPP_TRUSTED_HOSTS: "vault.example.com",
        PDPP_TRUSTED_PROXIES: "",
      },
      posture: "public_url",
      provider: "user_supplied_origin",
      origin_verified: { ...SUPERVISOR_OBSERVATION, outcome: { kind: "reaches_this_console" } },
    } as RemoteAccessConfig;
    const saved = await store.save(forged);
    assert.equal(saved.origin_verified, undefined);
    const onDisk = JSON.parse(await readFile(join(dir, "remote-access.json"), "utf8"));
    assert.equal(onDisk.origin_verified, undefined);
  });
});

test("supervised paused LAN load retains the selection but clears stale publication and allows Off", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "remote-access.json");
    const stale = {
      posture: "my_devices_only",
      provider: null,
      fields: {
        PDPP_BIND_HOST: "192.168.20.4",
        PDPP_REFERENCE_ORIGIN: "http://192.168.20.4:4321",
        PDPP_TRUSTED_HOSTS: "192.168.20.4",
        PDPP_TRUSTED_PROXIES: "",
      },
      my_devices_only: { lan_host: "192.168.20.4" },
      console_port: 4321,
    };
    const bytes = JSON.stringify(stale);
    await writeFile(path, bytes);
    const store = createRemoteAccessConfigStore(dir, undefined, { lanPaused: "public_address" });
    assert.deepEqual(await store.load(), {
      ...offRemoteAccessConfig(),
      posture: "my_devices_only",
      console_port: 4321,
      lan_paused: "public_address",
    });
    assert.equal(await readFile(path, "utf8"), bytes, "a paused read must not rewrite the saved choice");
    await store.save(offRemoteAccessConfig());
    assert.deepEqual(await store.load(), offRemoteAccessConfig());
  });
});

test("supervised paused LAN load handles no stored address without accepting an invalid pin", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "remote-access.json");
    const selected = { ...offRemoteAccessConfig(), posture: "my_devices_only" };
    const store = createRemoteAccessConfigStore(dir, undefined, { lanPaused: "no_network" });
    await writeFile(path, JSON.stringify(selected));
    assert.equal((await store.load()).lan_paused, "no_network");
    await assert.rejects(createRemoteAccessConfigStore(dir).load(), /needs this computer's address on your network, and DataConnect could not find one/);
    await writeFile(path, JSON.stringify({ ...selected, console_port: 0 }));
    await assert.rejects(store.load(), /Stored remote-access configuration is invalid/);
  });
});
