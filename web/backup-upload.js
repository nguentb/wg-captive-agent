"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");

function portalTarget(config) {
  const url = new URL(config.PORTAL_URL);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Backup relay requires an HTTPS Portal URL without credentials");
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(config.SERVER_NAME || "")) throw new Error("Set Server name to the registered portal node name");
  if (!config.BACKUP_PORTAL_TOKEN) throw new Error("Set the node API token registered on the portal");
  return new URL("/api/v1/backups", url);
}

async function uploadBackup(config, filePath, request = https.request) {
  try {
    const target = portalTarget(config);
    const size = fs.statSync(filePath).size;
    if (size < 2 || size > 40 * 1024 * 1024) throw new Error("Portal backup limit is 40 MiB");
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    const digest = hash.digest("hex");
    return await new Promise((resolve, reject) => {
      const req = request(target, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.BACKUP_PORTAL_TOKEN}`,
          "Content-Type": "application/gzip", "Content-Length": size,
          "X-Backup-Node": config.SERVER_NAME,
          "X-Backup-Filename": path.basename(filePath),
          "X-Backup-Sha256": digest,
        },
      }, (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
          if (text.length > 65536) req.destroy(new Error("Portal response too large"));
        });
        res.on("error", () => reject(new Error("Portal response interrupted")));
        res.on("end", () => {
          try {
            const body = JSON.parse(text);
            if (res.statusCode !== 202 || !body.ok || !["queued", "sent"].includes(body.backup?.state)) throw new Error();
            resolve({ ok: true, via: "portal", state: body.backup.state, id: body.backup.id });
          } catch { reject(new Error(`Portal rejected backup (HTTP ${res.statusCode})`)); }
        });
      });
      const deadline = setTimeout(() => req.destroy(new Error("Portal upload timeout")), 120000);
      req.on("close", () => clearTimeout(deadline));
      req.on("error", () => reject(new Error("Portal upload failed; local backup retained")));
      const file = fs.createReadStream(filePath);
      file.on("error", () => req.destroy(new Error("Cannot read backup")));
      req.on("close", () => file.destroy());
      file.pipe(req);
    });
  } catch (error) {
    return { ok: false, via: "portal", error: error.message };
  }
}
module.exports = { portalTarget, uploadBackup };
