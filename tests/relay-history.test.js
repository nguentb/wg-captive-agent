"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { schema, recordSql, summarySql } = require("../web/relay-history");
const { adminFixture } = require("./relay.test");
const generation = "enabled:wireguard:1:2";
function event(db, action, at, gen = generation, protocol = "wireguard") { db.exec(recordSql(action, protocol, gen, at)); }

test("one confirmed incident survives repeated opens, process restarts and many reconnect attempts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-incidents-"));
  const file = path.join(directory, "state.db");
  let db = new DatabaseSync(file);
  try {
    event(db, "sync", 1000);
    event(db, "healthy", 1010);
    event(db, "open", 1100);
    event(db, "open", 1105);
    event(db, "attempt", 1110);
    db.close(); db = new DatabaseSync(file);
    event(db, "sync", 1115);
    event(db, "open", 1116);
    event(db, "attempt", 1120);
    event(db, "attempt_ok", 1121);
    event(db, "healthy", 1125);
    event(db, "healthy", 1130);
    const rows = db.prepare("SELECT * FROM relay_outages").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].started_at, 1100);
    assert.equal(rows[0].closed_at, 1125);
    assert.equal(rows[0].attempts, 2);
    assert.equal(rows[0].outcome, "auto_recovered");
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("manual stop/profile change and failed reconnects are not counted as auto-recovery", () => {
  const db = new DatabaseSync(":memory:");
  try {
    event(db, "open", 1000);
    event(db, "attempt", 1001);
    event(db, "healthy", 1010);
    assert.equal(db.prepare("SELECT outcome FROM relay_outages").get().outcome, "recovered");
    event(db, "open", 1100);
    event(db, "attempt", 1101);
    event(db, "attempt_ok", 1102);
    event(db, "sync", 1110, "disabled:wireguard:2:3");
    event(db, "healthy", 1120, "enabled:wireguard:3:4");
    assert.equal(db.prepare("SELECT outcome FROM relay_outages ORDER BY id DESC LIMIT 1").get().outcome, "interrupted");
    event(db, "open", 1200, "enabled:wireguard:3:4");
    event(db, "sync", 1210, "enabled:amneziawg:4:5", "amneziawg");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_outages WHERE outcome='open'").get().n, 0);
  } finally { db.close(); }
});

test("rolling 24h clips durations, separates recovery timestamps and scopes protocols", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const now = 200000, since = now - 86400;
    event(db, "open", since - 100);
    event(db, "attempt", since - 90);
    event(db, "attempt_ok", since - 80);
    event(db, "healthy", since + 20);
    event(db, "open", now - 100);
    const row = db.prepare(summarySql("wireguard", now)).get();
    assert.equal(row.outages, 1);
    assert.equal(row.auto_recovered, 1);
    assert.equal(row.ongoing, 1);
    assert.equal(row.downtime_seconds, 120);
    assert.equal(JSON.parse(row.recent).length, 2);
    assert.equal(db.prepare(summarySql("amneziawg", now)).get().outages, 0);
  } finally { db.close(); }
});

test("retention prunes closed history older than seven days, never ongoing incidents", () => {
  const db = new DatabaseSync(":memory:");
  try {
    event(db, "open", 1000);
    event(db, "healthy", 1010);
    event(db, "open", 2000);
    event(db, "sync", 800000);
    const rows = db.prepare("SELECT * FROM relay_outages").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, "open");
    assert.throws(() => recordSql("bad", "wireguard", generation, 1));
    event(db, "sync", 800001, "enabled:wireguard:'; DROP TABLE relay_outages;--");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_outages").get().n, 1);
  } finally { db.close(); }
});

test("admin history reports no fabricated baseline and returns persisted events without secrets", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-history-api-"));
  try {
    const { api, dbPath } = adminFixture(directory);
    const config = api.loadConfig();
    assert.equal(api.relayHistorySummary(config).available, false);
    const db = new DatabaseSync(dbPath), now = Math.floor(Date.now() / 1000);
    db.exec(schema);
    event(db, "open", now - 100);
    event(db, "attempt", now - 95);
    event(db, "attempt_ok", now - 94);
    event(db, "healthy", now - 80);
    db.close();
    const result = api.relayHistorySummary(config);
    assert.equal(result.available, true);
    assert.equal(result.outages, 1);
    assert.equal(result.auto_recovered, 1);
    assert.equal(result.recent[0].attempts, 1);
    assert.equal(JSON.stringify(result).includes(generation), false);
    assert.equal(api.relayHistorySummary(config, "reality").supported, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
