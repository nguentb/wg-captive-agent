"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { schema, parseEvent, insertSql, ulogdConfig } = require("../web/blocked-audit");
const { adminFixture } = require("./relay.test");
const packet = { "oob.prefix": "WG_BLOCKED_DST", "ip.protocol": 6, "oob.time.sec": 2000000,
  src_ip: "10.8.0.2", dest_ip: "203.0.113.10", dest_port: 443, payload: "NEVER STORE THIS" };

test("audit accepts only marked IPv4 metadata and never persists payload", () => {
  const event = parseEvent(packet, 2000000);
  assert.equal(event.destination_port, 443);
  assert.equal(JSON.stringify(event).includes("NEVER"), false);
  assert.equal(parseEvent({ ...packet, "oob.prefix": "OTHER" }), null);
  assert.equal(parseEvent({ ...packet, src_ip: "bad" }), null);
  assert.equal(parseEvent({ ...packet, "ip.protocol": 256 }), null);
  assert.equal(parseEvent({ ...packet, dest_port: 90000 }, 2000000).destination_port, null);
});

test("client identity is snapshotted and unknown clients retain their source IP", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE client_state(ip TEXT PRIMARY KEY,name TEXT,public_key TEXT,source_present INTEGER DEFAULT 1); INSERT INTO client_state(ip,name,public_key) VALUES('10.8.0.2','Alice','public-test-key')");
    db.exec(insertSql([parseEvent(packet, 2000000)], 2000000));
    db.exec("UPDATE client_state SET name='Bob';");
    const first = db.prepare("SELECT * FROM blocked_access").get();
    assert.equal(first.client_name, "Alice"); assert.equal(first.client_key, "public-test-key");
    db.exec(insertSql([parseEvent({ ...packet, src_ip: "10.8.0.99" }, 2000000)], 2000000));
    assert.equal(db.prepare("SELECT client_name FROM blocked_access ORDER BY id DESC LIMIT 1").get().client_name, "Unknown client");
    db.exec("UPDATE client_state SET source_present=0");
    db.exec(insertSql([parseEvent(packet, 2000000)], 2000000));
    assert.equal(db.prepare("SELECT client_name FROM blocked_access ORDER BY id DESC LIMIT 1").get().client_name, "Unknown client");
    db.exec(insertSql([], 2000000 + 8 * 86400));
    assert.equal(db.prepare("SELECT COUNT(*) n FROM blocked_access").get().n, 0);
  } finally { db.close(); }
});

test("ulogd config is isolated, uses a private JSON FIFO and rejects injected paths", () => {
  const plugins = Array.from({ length: 5 }, (_, n) => "/usr/lib/ulogd/plugin" + n + ".so");
  assert.ok(ulogdConfig(plugins, 51822, "/run/audit/events.pipe").includes('file="/run/audit/events.pipe"'));
  assert.ok(ulogdConfig(plugins, 51822, "/run/audit/events.pipe").includes("unbind=0"));
  assert.ok(ulogdConfig(plugins, 51822, "/run/audit/events.pipe").includes('logfile="stdout"'));
  assert.equal(ulogdConfig(plugins, 51822, "/run/audit/events.pipe").includes('/dev/stderr'), false);
  assert.throws(() => ulogdConfig(plugins, 65536, "/run/audit/events.pipe"));
  assert.throws(() => ulogdConfig([...plugins.slice(1), '/tmp/x"\nstack=bad'], 51822, "/run/events.pipe"));
  assert.throws(() => ulogdConfig(plugins, 51822, '/tmp/x"\nbad'));
});

test("audit storage remains capped at 50000 rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(schema);
    db.exec("WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<50005) INSERT INTO blocked_access(recorded_at,source_ip,client_name,client_key,destination_ip,protocol) SELECT 2000000,'10.8.0.2','Alice','','203.0.113.10',6 FROM n");
    db.exec(insertSql([], 2000000));
    assert.equal(db.prepare("SELECT COUNT(*) n FROM blocked_access").get().n, 50000);
    assert.equal(db.prepare("SELECT MIN(id) n FROM blocked_access").get().n, 6);
  } finally { db.close(); }
});

test("blocked log API is authenticated, paginated, escaped and omits public keys", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "blocked-audit-api-"));
  try {
    const fixture = adminFixture(directory);
    fs.appendFileSync(path.join(directory, "agent.env"), "ADMIN_API_TOKEN=fixture-token\n");
    fixture.api.loadConfig();
    const db = new DatabaseSync(fixture.dbPath), now = Math.floor(Date.now() / 1000);
    db.exec(schema);
    const insert = db.prepare("INSERT INTO blocked_access(recorded_at,source_ip,client_name,client_key,destination_ip,protocol,destination_port) VALUES(?,?,?,?,?,?,?)");
    for (let n = 0; n < 55; n++) insert.run(now, "10.8.0.2", "Alice", "private-audit-identity", "203.0.113.10", 6, 443);
    db.close();
    const request = async (url, authorized = true) => {
      let status, data;
      await fixture.api.handleApi({ method: "GET", url, headers: authorized ? { authorization: "Bearer fixture-token" } : {} }, {
        writeHead(code) { status = code; }, end(body) { data = JSON.parse(body); }
      });
      return { status, data };
    };
    assert.equal((await request("/api/v1/blocked-access", false)).status, 401);
    const first = await request("/api/v1/blocked-access");
    assert.equal(first.data.records.length, 50);
    assert.equal(JSON.stringify(first.data).includes("private-audit-identity"), false);
    assert.equal((await request("/api/v1/blocked-access?before=" + first.data.next)).data.records.length, 5);
    assert.equal((await request("/api/v1/blocked-access?q=Alice")).data.records.length, 50);
    assert.equal((await request("/api/v1/blocked-access?q=" + encodeURIComponent("' OR 1=1 --"))).data.records.length, 0);
    assert.equal((await request("/api/v1/blocked-access?before=-1")).status, 400);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
