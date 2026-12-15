#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { parseEnv } = require("./configure-relay-stack");

function enableAwg(file) {
  const text = fs.readFileSync(file, "utf8"), config = parseEnv(text);
  const db = new DatabaseSync(config.STATE_DB || "/etc/wg-captive-agent.db");
  try {
    db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS node_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    db.prepare("INSERT INTO node_config(key,value) VALUES('RELAY_AWG_ENABLED','1') ON CONFLICT(key) DO UPDATE SET value='1',updated_at=CURRENT_TIMESTAMP").run();
    const lines = text.split(/\r?\n/).filter(line => !/^\s*RELAY_AWG_ENABLED=/.test(line));
    const temporary = `${file}.awg-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, lines.join("\n").replace(/\n*$/, "\n") + "RELAY_AWG_ENABLED=1\n", { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

if (require.main === module) {
  try { enableAwg(process.env.CONFIG_FILE || "/etc/wg-captive-agent.env"); console.log('AWG installed; AmneziaWG is now available in Relay.'); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { enableAwg };
