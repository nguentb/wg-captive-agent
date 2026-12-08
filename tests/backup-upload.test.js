"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const crypto = require("node:crypto");
const { portalTarget, uploadBackup } = require("../web/backup-upload");
const config = { PORTAL_URL: "https://portal.example.com/?old=query", SERVER_NAME: "ru", BACKUP_PORTAL_TOKEN: "secret-token" };
test("portal destination requires TLS, explicit node name and credential", () => {
  assert.equal(portalTarget(config).href, "https://portal.example.com/api/v1/backups");
  for (const change of [{ PORTAL_URL: "http://portal.example.com" }, { PORTAL_URL: "https://user:pass@portal.example.com" }, { SERVER_NAME: "../node" }, { BACKUP_PORTAL_TOKEN: "" }]) {
    assert.throws(() => portalTarget({ ...config, ...change }));
  }
});
test("uploads a binary archive with auth and checksum; queued is not delivered; never follows redirects", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-upload-"));
  const file = path.join(dir, "backup.tar.gz");
  const data = Buffer.from([31, 139, 0, 255, 10]);
  fs.writeFileSync(file, data);
  let status = 202, payload = { ok: true, backup: { id: "backup-id", state: "queued" } };
  let calls = 0;
  const server = http.createServer(async (req, res) => {
    calls++;
    assert.equal(req.headers.authorization, "Bearer secret-token");
    assert.equal(req.headers["x-backup-node"], "ru");
    assert.equal(req.headers["x-backup-sha256"], crypto.createHash("sha256").update(data).digest("hex"));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), data);
    res.writeHead(status, { Location: "https://evil.invalid" });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = (_url, options, callback) => http.request({ ...options, host: "127.0.0.1", port: server.address().port, path: "/api/v1/backups" }, callback);
  assert.deepEqual(await uploadBackup(config, file, request), { ok: true, via: "portal", state: "queued", id: "backup-id" });
  status = 302;
  assert.equal((await uploadBackup(config, file, request)).ok, false);
  status = 202;
  payload = { ok: false, error: "token=secret" };
  const failed = await uploadBackup(config, file, request);
  assert.equal(failed.ok, false);
  assert.doesNotMatch(failed.error, /secret/);
  assert.equal(calls, 3);
  assert.equal(fs.existsSync(file), true);
});
