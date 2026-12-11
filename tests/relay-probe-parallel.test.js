"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const { probeParallel } = require("../web/relay-probe");

function pings({ successAt = -1, fail = false, ignoreTerm = false } = {}) {
  const children = [];
  const spawnPing = (host, source, timeout) => {
    const child = new EventEmitter();
    Object.assign(child, { host, source, timeout, closed: false, signals: [] });
    const close = code => {
      if (child.closed) return;
      child.closed = true;
      child.emit("close", code);
    };
    child.kill = signal => {
      child.signals.push(signal);
      if (signal !== "SIGTERM" || !ignoreTerm) setImmediate(() => close(null));
      return true;
    };
    children.push(child);
    if (children.length === successAt) setTimeout(() => close(0), 20);
    else if (fail) setImmediate(() => { child.emit("error", new Error("ping unavailable")); close(1); });
    return child;
  };
  return { children, spawnPing };
}

async function closedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test("parallel probe starts all targets, accepts ICMP success and reaps losers", async () => {
  const { children, spawnPing } = pings({ successAt: 2 });
  const ok = await probeParallel(["127.0.0.1", "127.0.0.2", "127.0.0.3"], "127.0.0.1", {
    port: await closedPort(), timeout: 5000, spawnPing
  });
  assert.equal(ok, true);
  assert.equal(children.length, 3);
  assert.ok(children.every(child => child.source === "127.0.0.1" && child.timeout === 5000 && child.closed));
  assert.ok(children[0].signals.includes("SIGTERM"));
  assert.ok(children[2].signals.includes("SIGTERM"));
});

test("TCP success works without ping and binds the requested source", async () => {
  let peer;
  const server = net.createServer(socket => { peer = socket.remoteAddress; socket.end(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { children, spawnPing } = pings();
    assert.equal(await probeParallel(["127.0.0.1"], "127.0.0.1", {
      port: server.address().port, timeout: 5000, spawnPing
    }), true);
    assert.equal(peer, "127.0.0.1");
    assert.ok(children.every(child => child.closed));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("all failed attempts fail early, including a missing ping executable", async () => {
  const { children, spawnPing } = pings({ fail: true });
  assert.equal(await probeParallel(["127.0.0.1", "127.0.0.2"], "127.0.0.1", {
    port: await closedPort(), timeout: 5000, spawnPing
  }), false);
  assert.ok(children.every(child => child.closed));
});

test("one deadline bounds all attempts and escalates stuck children", async () => {
  const { children, spawnPing } = pings({ ignoreTerm: true });
  const start = performance.now();
  assert.equal(await probeParallel(["127.0.0.1", "127.0.0.2", "127.0.0.3"], "127.0.0.1", {
    port: await closedPort(), timeout: 80, spawnPing
  }), false);
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 75 && elapsed < 1500, `unexpected timeout ${elapsed}ms`);
  assert.ok(children.every(child => child.closed && child.signals.includes("SIGKILL")));
});

test("abort cancels and reaps running probes; pre-abort and invalid inputs spawn nothing", async () => {
  const controller = new AbortController();
  const { children, spawnPing } = pings();
  const pending = probeParallel(["127.0.0.1"], "127.0.0.1", {
    port: await closedPort(), timeout: 5000, spawnPing, signal: controller.signal
  });
  controller.abort();
  assert.equal(await pending, false);
  assert.ok(children.every(child => child.closed));
  const before = children.length;
  assert.equal(await probeParallel(["127.0.0.1"], "127.0.0.1", { spawnPing, signal: controller.signal }), false);
  assert.equal(await probeParallel(["example.com"], "127.0.0.1", { spawnPing }), false);
  assert.equal(await probeParallel(["127.0.0.1"], "127.0.0.1", { timeout: 0, spawnPing }), false);
  assert.equal(children.length, before);
});

test("timeout reaps actual subprocesses before returning", async () => {
  const children = [];
  const spawnPing = () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(child);
    return child;
  };
  assert.equal(await probeParallel(["127.0.0.1", "127.0.0.2"], "127.0.0.1", {
    port: await closedPort(), timeout: 150, spawnPing
  }), false);
  assert.equal(children.length, 2);
  assert.ok(children.every(child => child.exitCode !== null || child.signalCode !== null));
});
