"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { publicIpv4, detectServerIp } = require("../scripts/detect-server-ip");

function fixture(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "server-ip-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "agent.env");
  fs.writeFileSync(file, text);
  return file;
}

test("installer detects IPv4, saves once and preserves other settings", t => {
  const file = fixture(t, "# config\nSERVER_NAME=relay\nSERVER_PUBLIC_IP=\nSECRET='keep me'\n");
  const result = detectServerIp(file, (command, args, options) => {
    assert.equal(command, "curl");
    assert.ok(args.includes("-4"));
    assert.ok(args.includes("--noproxy"));
    assert.ok(args.includes("--max-time"));
    assert.equal(options.timeout, 5000);
    return "8.8.4.4\n";
  });
  assert.deepEqual(result, { ip: "8.8.4.4", saved: true });
  assert.equal(fs.readFileSync(file, "utf8"), "# config\nSERVER_NAME=relay\nSECRET='keep me'\nSERVER_PUBLIC_IP=8.8.4.4\n");
  detectServerIp(file, () => { throw new Error("must not query again"); });
});

test("configured IP is untouched, including quoted values", t => {
  for (const value of ["9.9.9.9", "'9.9.9.9'", '"9.9.9.9"']) {
    const text = `SERVER_PUBLIC_IP=${value}\n`;
    const file = fixture(t, text);
    assert.deepEqual(detectServerIp(file, () => assert.fail("unexpected network request")), { ip: "9.9.9.9", saved: false });
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
});

test("failed endpoint falls back; old sample IP is replaced", t => {
  const file = fixture(t, "SERVER_PUBLIC_IP=203.0.113.20\n");
  let calls = 0;
  const result = detectServerIp(file, () => { if (++calls === 1) throw new Error("timeout"); return "1.1.1.1"; });
  assert.equal(calls, 2);
  assert.equal(result.ip, "1.1.1.1");
});

test("invalid responses or unavailable curl never change configuration", t => {
  for (const response of ["<html>error</html>", "10.0.0.1", "::1", "1.1.1.1\nBAD=1", null]) {
    const text = "SERVER_NAME=relay\nSERVER_PUBLIC_IP=\n";
    const file = fixture(t, text);
    let calls = 0;
    assert.deepEqual(detectServerIp(file, () => { calls++; if (response === null) throw new Error("missing curl"); return response; }), { ip: "", saved: false });
    assert.equal(calls, 2);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
});

test("public IPv4 validation excludes local, documentation and multicast addresses", () => {
  for (const ip of ["0.0.0.0", "127.0.0.1", "169.254.1.1", "172.16.1.1", "192.168.1.1", "100.64.0.1", "198.18.0.1", "203.0.113.20", "224.0.0.1", "255.255.255.255", "999.1.1.1"]) assert.equal(publicIpv4(ip), false, ip);
  assert.equal(publicIpv4("8.8.8.8"), true);
});

test("SQLite IP takes priority; empty or old database values receive detected IP", t => {
  for (const value of ["9.9.9.9", "", "203.0.113.20"]) {
    const file = fixture(t, "SERVER_PUBLIC_IP=203.0.113.20\n");
    const dbPath = path.join(path.dirname(file), "state.db");
    fs.appendFileSync(file, `STATE_DB=${dbPath}\n`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE node_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)");
      db.prepare("INSERT INTO node_config(key,value) VALUES('SERVER_PUBLIC_IP',?)").run(value);
      const result = detectServerIp(file, () => {
        if (value === "9.9.9.9") assert.fail("configured DB IP must be preserved");
        return "8.8.4.4";
      });
      assert.equal(result.ip, value === "9.9.9.9" ? value : "8.8.4.4");
      assert.equal(db.prepare("SELECT value FROM node_config WHERE key='SERVER_PUBLIC_IP'").get().value, result.ip);
    } finally { db.close(); }
  }
});
