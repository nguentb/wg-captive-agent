"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { adminFixture } = require("./relay.test");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-safety-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, ...adminFixture(dir) };
}

test("backup rejects missing, invalid and unreadable container data, without sending a partial backup", async t => {
  const { api, dir } = fixture(t);
  const config = api.loadConfig();
  await assert.rejects(api.createBackup({ ...config, WG_EASY_JSON: path.join(dir, "missing") }, true), /Cannot read wg-easy/);
  await assert.rejects(api.createBackup({ ...config, WG_EASY_CONTAINER: "unavailable" }, true), /configured container/);
  for (const content of ["", "invalid json", "null", "[]"]) {
    fs.writeFileSync(config.WG_EASY_JSON, content);
    await assert.rejects(api.createBackup(config, true), /Invalid wg-easy JSON/);
  }
  assert.equal(fs.existsSync(config.BACKUP_DIR), false);
});

test("invalid or incompatible restore preserves the live DB and never stops relay", async t => {
  const { api, dbPath, commands, dir } = fixture(t);
  const config = api.loadConfig();
  const before = fs.readFileSync(dbPath);
  const input = path.join(dir, "input"); fs.mkdirSync(input);
  const candidate = path.join(input, "state-db"), archive = path.join(dir, "invalid.tar.gz");
  for (const kind of ["corrupt", "unrelated", "incompatible"]) {
    fs.rmSync(candidate, { force: true });
    if (kind === "corrupt") fs.writeFileSync(candidate, "invalid database");
    else {
      const db = new DatabaseSync(candidate);
      db.exec(kind === "unrelated" ? "CREATE TABLE unrelated(id);" : "CREATE TABLE client_state(wrong); CREATE TABLE node_config(wrong); CREATE TABLE relay_config(wrong);");
      db.close();
    }
    execFileSync("tar", ["-czf", archive, "-C", input, "state-db"]);
    await assert.rejects(api.restoreBackup(config, fs.readFileSync(archive)));
    assert.deepEqual(fs.readFileSync(dbPath), before);
    assert.equal(commands.some(item => item.args[0] === "relay-disable"), false);
  }
});

test("failed archive creation removes temporary data and partial archive", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-failure-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { api, commands } = adminFixture(dir, { failBackupTar: true });
  await assert.rejects(api.createBackup(api.loadConfig(), true), /Backup tar failed/);
  const tar = commands.find(item => item.command === "tar" && item.args[0] === "-czf");
  assert.ok(tar);
  assert.equal(fs.existsSync(tar.args[1]), false);
  assert.equal(fs.existsSync(tar.args[3]), false);
});

test("valid restore still leaves wg-easy peers for manual restoration", async t => {
  const { api, dir } = fixture(t);
  const config = api.loadConfig();
  const first = await api.createBackup(config, false);
  const second = await api.createBackup(config, false);
  assert.notEqual(first.path, second.path);
  const unpack = path.join(dir, "unpack"); fs.mkdirSync(unpack);
  execFileSync("tar", ["-xzf", first.path, "-C", unpack]);
  assert.equal(fs.readFileSync(path.join(unpack, "wg0.json"), "utf8"), fs.readFileSync(config.WG_EASY_JSON, "utf8"));
  const peers = JSON.stringify({ server: {}, clients: { current: { name: "keep me" } } });
  fs.writeFileSync(config.WG_EASY_JSON, peers);
  const result = await api.restoreBackup(config, fs.readFileSync(first.path));
  assert.equal(result.wg0_json_restored, false);
  assert.equal(fs.readFileSync(config.WG_EASY_JSON, "utf8"), peers);
});
