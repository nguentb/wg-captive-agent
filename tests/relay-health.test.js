"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { adminFixture } = require("./relay.test");

test("relay health is typed, generation-scoped and marks overdue checks", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-health-"));
  try {
    const { api } = adminFixture(directory);
    const config = { RELAY_HEALTH_FILE: path.join(directory, "health"), RELAY_TUNNEL_FLAG: path.join(directory, "intent") };
    const generation = "enabled:wireguard:123:456";
    const now = Math.floor(Date.now() / 1000);
    fs.writeFileSync(config.RELAY_TUNNEL_FLAG, generation);
    const write = (check, gen = generation) => fs.writeFileSync(config.RELAY_HEALTH_FILE,
      `watchdog_state: reconnecting\nwatchdog_failures: 3\nwatchdog_last_check: ${check}\nwatchdog_last_restart: ${now - 1}\nwatchdog_reconnects: 2\nwatchdog_protocol: wireguard\nwatchdog_generation: ${gen}\n`);
    write(now);
    let health = api.readWatchdogHealth(config);
    assert.equal(health.available, true);
    assert.equal(health.state, "reconnecting");
    assert.equal(health.reconnects, 2);
    assert.equal(health.stale, false);
    write(now - 180);
    assert.equal(api.readWatchdogHealth(config).stale, true);
    write(now, "enabled:wireguard:other:profile");
    health = api.readWatchdogHealth(config);
    assert.equal(health.available, false);
    assert.equal(health.last_restart, 0);
    fs.writeFileSync(config.RELAY_TUNNEL_FLAG, "disabled:wireguard:124:456");
    assert.equal(api.readWatchdogHealth(config).enabled, false);
    fs.rmSync(config.RELAY_HEALTH_FILE);
    assert.equal(api.readWatchdogHealth(config).available, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("runtime summary keeps only readable tunnel details; generated client JS compiles", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-runtime-"));
  try {
    const { api } = adminFixture(directory);
    const runtime = api.relayRuntime("relay_exit_if: wg-exit\nrelay_client_subnet: 10.8.0.0/24\n  private key: secret\n  endpoint: 203.0.113.9:51820\n  latest handshake: 12 seconds ago\n  transfer: 1 MiB received, 2 MiB sent\n");
    assert.equal(runtime.interface, "wg-exit");
    assert.equal(runtime.handshake, "12 seconds ago");
    assert.equal(runtime.endpoint, "203.0.113.9:51820");
    assert.equal(JSON.stringify(runtime).includes("secret"), false);
    new vm.Script(api.clientJs());
    assert.ok(api.appPage().includes('id="relayStatusDetails"'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("health endpoint requires authentication and does not execute relay-status", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-health-api-"));
  try {
    const fixture = adminFixture(directory);
    const file = path.join(directory, "agent.env");
    fs.appendFileSync(file, `ADMIN_API_TOKEN=fixture-token\nRELAY_HEALTH_FILE=${path.join(directory, "health")}\nRELAY_TUNNEL_FLAG=${path.join(directory, "intent")}\n`);
    const request = async authorized => {
      let status, headers, data;
      await fixture.api.handleApi({ method: "GET", url: "/api/v1/relay/health", headers: authorized ? { authorization: "Bearer fixture-token" } : {} }, {
        writeHead(code, values) { status = code; headers = values; },
        end(body) { data = JSON.parse(body); }
      });
      return { status, headers, data };
    };
    assert.equal((await request(false)).status, 401);
    const before = fixture.statusReads();
    const response = await request(true);
    assert.equal(response.status, 200);
    assert.equal(response.data.health.available, false);
    assert.ok(response.headers["Cache-Control"].includes("no-store"));
    assert.equal(fixture.statusReads(), before);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
