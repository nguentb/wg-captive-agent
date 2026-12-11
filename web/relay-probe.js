"use strict";
const net = require("node:net");
const { spawn } = require("node:child_process");

function probe(host, localAddress, port = 443, timeout = 2000) {
  return new Promise((resolve) => {
    if (net.isIP(host) !== 4 || net.isIP(localAddress) !== 4) return resolve(false);
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect({ host, port, localAddress, family: 4 }, () => finish(true));
  });
}

function probeParallel(hosts, localAddress, { port = 443, timeout = 5000, signal,
  spawnPing = (host, source, ms) => spawn("ping", ["-4", "-n", "-I", source,
    "-c", "1", "-W", String(Math.ceil(ms / 1000)), host], { stdio: "ignore" }) } = {}) {
  if (!Array.isArray(hosts) || !hosts.length || hosts.length > 8 ||
      hosts.some(host => net.isIP(host) !== 4) || net.isIP(localAddress) !== 4 ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > 30000 ||
      !Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise(resolve => {
    const sockets = [], children = [];
    let settled = false, pending = hosts.length * 2, deadline;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      for (const socket of sockets) socket.destroy();
      // Reap every ping before the caller removes the tunnel-only routes.
      for (const child of children) {
        if (child.exited) continue;
        child.process.kill("SIGTERM");
        child.killTimer = setTimeout(() => child.process.kill("SIGKILL"), 100);
      }
      Promise.all(children.map(child => child.closed)).then(() => resolve(ok));
    };
    const abort = () => finish(false);
    const failed = () => { if (--pending === 0) finish(false); };
    if (signal?.aborted) { finish(false); return; }
    signal?.addEventListener("abort", abort, { once: true });
    deadline = setTimeout(() => finish(false), timeout);
    for (const host of hosts) {
      const socket = new net.Socket();
      sockets.push(socket);
      socket.once("error", failed);
      socket.connect({ host, port, localAddress, family: 4 }, () => finish(true));
      try {
        const process = spawnPing(host, localAddress, timeout);
        const child = { process, exited: false, killTimer: undefined };
        child.closed = new Promise(closed => {
          process.once("error", () => {});
          process.once("close", code => {
            child.exited = true;
            clearTimeout(child.killTimer);
            closed();
            if (code === 0) finish(true); else failed();
          });
        });
        children.push(child);
      } catch { failed(); }
    }
  });
}

if (require.main === module) {
  if (process.argv[2] === "--parallel") {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    probeParallel(process.argv.slice(5), process.argv[3], {
      timeout: Number(process.argv[4]), signal: controller.signal
    }).then(ok => {
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
      process.exitCode = ok ? 0 : 1;
    });
  } else probe(process.argv[2], process.argv[3]).then(ok => { process.exitCode = ok ? 0 : 1; });
}
module.exports = { probe, probeParallel };
