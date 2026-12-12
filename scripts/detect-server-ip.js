#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const net = require("node:net");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

function envValue(lines, key) {
  let value = "";
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match || match[1] !== key) continue;
    value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  }
  return value;
}

function configuredDbIp(file) {
  if (!fs.existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_config'").get()) return undefined;
    return db.prepare("SELECT value FROM node_config WHERE key='SERVER_PUBLIC_IP'").get()?.value;
  } finally { db.close(); }
}

function saveDbIp(file, ip) {
  if (!fs.existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_config'").get()) return;
    db.prepare("INSERT INTO node_config(key,value,updated_at) VALUES('SERVER_PUBLIC_IP',?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP WHERE node_config.value IN ('','203.0.113.20')").run(ip);
  } finally { db.close(); }
}

function publicIpv4(value) {
  if (!net.isIPv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168) &&
    !(a === 198 && (b === 18 || b === 19)) &&
    !value.startsWith("192.0.0.") && !value.startsWith("192.0.2.") &&
    !value.startsWith("198.51.100.") && !value.startsWith("203.0.113.");
}

function detectServerIp(file, run = execFileSync) {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const dbPath = envValue(lines, "STATE_DB") || "/etc/wg-captive-agent.db";
  const current = configuredDbIp(dbPath) ?? envValue(lines, "SERVER_PUBLIC_IP");
  // Older releases shipped this documentation address as the default.
  if (current && current !== "203.0.113.20") return { ip: current, saved: false };
  for (const url of ["https://api.ipify.org", "https://ipv4.icanhazip.com"]) {
    let ip;
    try {
      ip = run("curl", ["-4", "--noproxy", "*", "--fail", "--silent", "--show-error",
        "--connect-timeout", "2", "--max-time", "4", "--max-filesize", "64", url],
      { encoding: "utf8", timeout: 5000, maxBuffer: 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch { continue; }
    if (!publicIpv4(ip)) continue;
    const updated = lines.filter(line => !/^\s*SERVER_PUBLIC_IP=/.test(line)).join("\n");
    const temporary = `${file}.ip-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, updated.replace(/\n?$/, "\n") + `SERVER_PUBLIC_IP=${ip}\n`, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    saveDbIp(dbPath, ip);
    return { ip, saved: true };
  }
  return { ip: "", saved: false };
}

if (require.main === module) {
  try {
    const result = detectServerIp(process.argv[2] || "/etc/wg-captive-agent.env");
    console.log(result.ip ? `[wg-captive] Server IP ${result.saved ? "detected and saved" : "preserved"}: ${result.ip}` :
      "[wg-captive] WARNING: public IPv4 detection failed; set Server IP in Settings.");
  } catch (error) {
    console.error(`[wg-captive] WARNING: could not save Server IP: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { publicIpv4, detectServerIp };
