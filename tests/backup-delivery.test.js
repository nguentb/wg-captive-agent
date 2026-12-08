"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { adminFixture } = require("./relay.test");

test("portal mode uploads without local bot credentials, reports queue/failure and retains local archive", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-delivery-"));
  try {
    const calls = [];
    let ok = true;
    const f = adminFixture(dir, { uploadBackup: async (config, file) => {
      calls.push(file);
      assert.equal(config.BACKUP_PORTAL_TOKEN, "node-token");
      assert.equal(fs.existsSync(file), true);
      return ok ? { ok: true, via: "portal", state: "queued" } : { ok: false, via: "portal", error: "unreachable" };
    } });
    f.api.loadConfig();
    const db = new DatabaseSync(f.dbPath);
    db.exec("INSERT INTO node_config(key,value) VALUES ('BACKUP_DELIVERY','portal'),('BACKUP_PORTAL_TOKEN','node-token'),('PORTAL_URL','https://portal.example.com'),('SERVER_NAME','ru');");
    db.close();
    const config = f.api.loadConfig();
    const visible = f.api.publicConfig(config);
    assert.equal(visible.BACKUP_PORTAL_TOKEN, undefined);
    assert.equal(visible.BACKUP_PORTAL_TOKEN_SET, true);
    const queued = await f.api.createBackup(config, true);
    assert.equal(queued.telegram.state, "queued");
    assert.equal(fs.existsSync(queued.path), true);
    ok = false;
    const failed = await f.api.createBackup(config, true);
    assert.equal(failed.telegram.ok, false);
    assert.equal(fs.existsSync(failed.path), true);
    await f.api.createBackup({ ...config, TELEGRAM_BACKUP_ENABLED: "0" }, true);
    await f.api.createBackup(config, false);
    assert.equal(calls.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
