#!/usr/bin/env node
"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, execFileSync } = require("child_process");
const crypto = require("crypto");
const dns = require("dns").promises;
const { relayProtocol, normalizeAmneziaConfig } = require("./relay-config");
const { normalizeRealityConfig } = require("./reality-config");
const { uploadBackup } = require("./backup-upload");
const relayHistory = require("./relay-history");
const blockedAudit = require("./blocked-audit");

const CONFIG_FILE = process.env.CONFIG_FILE || "/etc/wg-captive-agent.env";
const HOST = process.env.ADMIN_HOST || "0.0.0.0";
const PORT = Number(process.env.ADMIN_PORT || "51822");
const CAPTIVE_REDIRECT_HOST = process.env.CAPTIVE_REDIRECT_HOST || "0.0.0.0";
const CAPTIVE_REDIRECT_PORT = Number(process.env.CAPTIVE_REDIRECT_PORT || "51823");
const AGENT_BIN = process.env.AGENT_BIN || "/usr/local/sbin/wg-captive-agent";

let lastAutoBackupKey = "";
let expiryCheckTimer = null;
let redirectTokenCleanupTimer = null;
let syncQueue = Promise.resolve();
let relayQueue = Promise.resolve();
let relayOperationsPending = 0;
let dbInitPath = "";

function parseEnv(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    env[match[1]] = value;
  }
  return env;
}

function portalHostFromUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return raw.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0];
  }
}

function isIpv4(value) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(String(value || "")) && String(value).split(".").every((part) => Number(part) >= 0 && Number(part) <= 255);
}

async function resolvePortalIp(portalUrl) {
  const host = portalHostFromUrl(portalUrl);
  if (!host) return "";
  if (isIpv4(host)) return host;
  const result = await dns.lookup(host, { family: 4 });
  return result.address || "";
}
function shellValue(value) {
  if (/^[A-Za-z0-9_./,: -]*$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function loadEnvConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  return parseEnv(fs.readFileSync(CONFIG_FILE, "utf8"));
}

function stateDbPath(config = {}) { return config.STATE_DB || "/etc/wg-captive-agent.db"; }

function sqlQuote(value) {
  if (value === null || value === undefined) return "NULL";
  return '\'' + String(value).replace(/'/g, "''") + '\'';
}

function sqliteRaw(config, sql) {
  const db = stateDbPath(config);
  fs.mkdirSync(path.dirname(db), { recursive: true });
  return execFileSync("sqlite3", [db, sql], { encoding: "utf8", timeout: 5000 });
}

function sqliteRows(config, sql) {
  const db = stateDbPath(config);
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const out = execFileSync("sqlite3", ["-json", db, sql], { encoding: "utf8", timeout: 5000 }).trim();
  return out ? JSON.parse(out) : [];
}

function dbAvailable(config) {
  try {
    execFileSync("sqlite3", ["-version"], { encoding: "utf8", timeout: 2000 });
    initDb(config);
    return true;
  } catch {
    return false;
  }
}

function initDb(config) {
  const db = stateDbPath(config);
  if (dbInitPath === db) return;
  sqliteRaw(config, `
CREATE TABLE IF NOT EXISTS client_state (
  ip TEXT PRIMARY KEY,
  name TEXT,
  public_key TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  expired_at TEXT,
  source_order INTEGER NOT NULL DEFAULT 999999,
  source_present INTEGER NOT NULL DEFAULT 1,
  source_missing_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_client_state_disabled ON client_state(disabled);
CREATE INDEX IF NOT EXISTS idx_client_state_expires_at ON client_state(expires_at);
CREATE INDEX IF NOT EXISTS idx_client_state_expired_at ON client_state(expired_at);
CREATE TABLE IF NOT EXISTS node_config (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS captive_redirect_tokens (
  token TEXT PRIMARY KEY,
  client_ip TEXT NOT NULL,
  node_name TEXT NOT NULL,
  status TEXT NOT NULL,
  client_name TEXT,
  client_expires_at TEXT,
  token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_captive_redirect_tokens_expires ON captive_redirect_tokens(token_expires_at);
CREATE TABLE IF NOT EXISTS relay_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  exit_if TEXT NOT NULL DEFAULT 'wg-exit',
  client_subnet TEXT NOT NULL DEFAULT '10.8.0.0/24',
  route_table INTEGER NOT NULL DEFAULT 200,
  exit_conf_path TEXT NOT NULL DEFAULT '/etc/wg-captive-relay-exit.conf',
  exit_conf TEXT,
  imported_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO relay_config(id) VALUES(1);
${relayHistory.schema}
${blockedAudit.schema}
`);
  ensureDbColumn(config, "client_state", "expired_at", "TEXT");
  ensureDbColumn(config, "client_state", "source_order", "INTEGER NOT NULL DEFAULT 999999");
  ensureDbColumn(config, "client_state", "source_present", "INTEGER NOT NULL DEFAULT 1");
  ensureDbColumn(config, "client_state", "source_missing_at", "TEXT");
  ensureDbColumn(config, "relay_config", "protocol", "TEXT NOT NULL DEFAULT 'wireguard'");
  const newAwgPath = ensureDbColumn(config, "relay_config", "amneziawg_conf_path", "TEXT NOT NULL DEFAULT '/etc/wg-captive-relay-awg.conf'");
  if (newAwgPath && config.RELAY_AMNEZIAWG_CONF) sqliteRaw(config, `UPDATE relay_config SET amneziawg_conf_path=${sqlQuote(config.RELAY_AMNEZIAWG_CONF)} WHERE id=1`);
  ensureDbColumn(config, "relay_config", "amneziawg_conf", "TEXT");
  ensureDbColumn(config, "relay_config", "amneziawg_imported_at", "TEXT");
  const newRealityPath = ensureDbColumn(config, "relay_config", "reality_conf_path", "TEXT NOT NULL DEFAULT '/etc/wg-captive-relay-reality.json'");
  if (newRealityPath && config.RELAY_REALITY_CONF) sqliteRaw(config, `UPDATE relay_config SET reality_conf_path=${sqlQuote(config.RELAY_REALITY_CONF)} WHERE id=1`);
  ensureDbColumn(config, "relay_config", "reality_conf", "TEXT");
  ensureDbColumn(config, "relay_config", "reality_imported_at", "TEXT");
  // Legacy Xray remains archived; the new protocol only accepts validated REALITY profiles.
  sqliteRaw(config, "UPDATE relay_config SET protocol='wireguard', enabled=0 WHERE protocol NOT IN ('wireguard','amneziawg','reality')");
  fs.chmodSync(db, 0o600);
  dbInitPath = db;
}

function ensureDbColumn(config, table, column, type) {
  const exists = sqliteRows(config, `PRAGMA table_info(${table})`).some((row) => row.name === column);
  if (!exists) sqliteRaw(config, `ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  return !exists;
}

function dbGetNodeConfig(config) {
  if (!dbAvailable(config)) return {};
  const rows = sqliteRows(config, "SELECT key, value FROM node_config");
  return Object.fromEntries(rows.map((row) => [row.key, row.value || ""]));
}

function dbCreateRedirectToken(config, clientIp) {
  initDb(config);
  const clients = loadClients(config);
  const client = clients.find((item) => item.ip === clientIp) || { ip: clientIp, name: clientIp, status: "unknown", expires_at: "" };
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenExpiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const nodeName = config.SERVER_NAME || os.hostname();
  sqliteRaw(config,
    `INSERT INTO captive_redirect_tokens(token,client_ip,node_name,status,client_name,client_expires_at,token_expires_at,created_at) VALUES(` +
    `${sqlQuote(token)},${sqlQuote(client.ip)},${sqlQuote(nodeName)},${sqlQuote(client.status || "unknown")},${sqlQuote(client.name || client.ip)},${sqlQuote(client.expires_at || "")},${sqlQuote(tokenExpiresAt)},CURRENT_TIMESTAMP)`
  );
  return { token, token_expires_at: tokenExpiresAt, client };
}

function dbGetRedirectToken(config, token) {
  if (!token || !dbAvailable(config)) return null;
  const row = sqliteRows(config, `SELECT token, client_ip, node_name, status, client_name, client_expires_at, token_expires_at, created_at FROM captive_redirect_tokens WHERE token=${sqlQuote(token)} LIMIT 1`)[0] || null;
  if (!row) return null;
  if (Date.parse(row.token_expires_at) <= Date.now()) return null;
  return row;
}

function dbDeleteExpiredRedirectTokens(config) {
  if (!dbAvailable(config)) return { deleted: 0 };
  const before = Number(sqliteRaw(config, "SELECT COUNT(*) FROM captive_redirect_tokens;").trim() || 0);
  sqliteRaw(config, `DELETE FROM captive_redirect_tokens WHERE datetime(token_expires_at) <= datetime('now')`);
  const after = Number(sqliteRaw(config, "SELECT COUNT(*) FROM captive_redirect_tokens;").trim() || 0);
  return { deleted: Math.max(0, before - after) };
}

function dbGetRelayConfig(config) {
  if (!dbAvailable(config)) return {};
  const rows = sqliteRows(config, "SELECT enabled, exit_if, client_subnet, route_table, exit_conf_path, imported_at, protocol, amneziawg_conf_path, reality_conf_path FROM relay_config WHERE id = 1");
  return rows[0] || {};
}

function dbSetNodeConfig(config, patch) {
  if (!dbAvailable(config)) return false;
  const statements = Object.entries(patch).map(([key, value]) => (
    `INSERT INTO node_config(key,value,updated_at) VALUES(${sqlQuote(key)},${sqlQuote(value)},CURRENT_TIMESTAMP) ` +
    `ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP`
  ));
  if (statements.length) sqliteRaw(config, statements.join(";\n"));
  return true;
}

function dbListApiTokens(config) {
  if (!dbAvailable(config)) return [];
  return sqliteRows(config, "SELECT id, name, prefix, created_at FROM api_tokens ORDER BY created_at DESC");
}

function dbCreateApiToken(config, name) {
  if (!dbAvailable(config)) throw new Error("SQLite is not available");
  const id = crypto.randomBytes(8).toString("hex");
  const token = "wgc_" + crypto.randomBytes(32).toString("base64url");
  const label = String(name || "API token").trim().slice(0, 80) || "API token";
  const prefix = token.slice(0, 12);
  sqliteRaw(config, `INSERT INTO api_tokens(id,name,token,prefix,created_at) VALUES(${sqlQuote(id)},${sqlQuote(label)},${sqlQuote(token)},${sqlQuote(prefix)},CURRENT_TIMESTAMP)`);
  return { item: { id, name: label, prefix, created_at: new Date().toISOString() }, token };
}

function dbGetApiToken(config, id) {
  if (!dbAvailable(config) || !/^[a-f0-9]{16}$/.test(String(id || ""))) return null;
  return sqliteRows(config, `SELECT id, name, token, prefix, created_at FROM api_tokens WHERE id=${sqlQuote(id)} LIMIT 1`)[0] || null;
}

function dbDeleteApiToken(config, id) {
  if (!dbAvailable(config) || !/^[a-f0-9]{16}$/.test(String(id || ""))) return false;
  sqliteRaw(config, `DELETE FROM api_tokens WHERE id=${sqlQuote(id)}`);
  return true;
}

function dbApiTokenMatches(config, token) {
  if (!token || !dbAvailable(config)) return false;
  return sqliteRows(config, `SELECT id FROM api_tokens WHERE token=${sqlQuote(token)} LIMIT 1`).length > 0;
}

function publicConfig(config) { const out = { ...config }; delete out.ADMIN_PASSWORD; delete out.ADMIN_PASSWORD_HASH; delete out.ADMIN_SESSION_SECRET; out.BACKUP_PORTAL_TOKEN_SET = Boolean(out.BACKUP_PORTAL_TOKEN); delete out.BACKUP_PORTAL_TOKEN; return out; }

function loadConfig() {
  const env = loadEnvConfig();
  const config = { ...env };
  try {
    initDb(config);
    Object.assign(config, dbGetNodeConfig(config));
    const relay = dbGetRelayConfig(config);
    if (Object.keys(relay).length) {
      config.RELAY_ENABLED = String(relay.enabled ? 1 : 0);
      config.RELAY_EXIT_IF = relay.exit_if || config.RELAY_EXIT_IF || "wg-exit";
      config.RELAY_CLIENT_SUBNET = relay.client_subnet || config.RELAY_CLIENT_SUBNET || "10.8.0.0/24";
      config.RELAY_ROUTE_TABLE = String(relay.route_table || config.RELAY_ROUTE_TABLE || "200");
      config.RELAY_EXIT_CONF = relay.exit_conf_path || config.RELAY_EXIT_CONF || "/etc/wg-captive-relay-exit.conf";
      config.RELAY_UPDATED_AT = relay.imported_at || "";
      config.RELAY_PROTOCOL = relay.protocol || "wireguard";
      config.RELAY_AMNEZIAWG_CONF = relay.amneziawg_conf_path || "/etc/wg-captive-relay-awg.conf";
      config.RELAY_REALITY_CONF = relay.reality_conf_path || "/etc/wg-captive-relay-reality.json";
    }
  } catch {}
  if (!config.PORTAL_URL && config.PORTAL_IP) config.PORTAL_URL = `http://${config.PORTAL_IP}`;
  return config;
}

function saveConfigPatch(patch) {
  const config = loadEnvConfig();
  const relayPatch = {};
  const nodePatch = { ...patch };
  if ("RELAY_CLIENT_SUBNET" in nodePatch) {
    relayPatch.client_subnet = nodePatch.RELAY_CLIENT_SUBNET;
    delete nodePatch.RELAY_CLIENT_SUBNET;
  }
  if ("RELAY_ENABLED" in nodePatch) {
    relayPatch.enabled = nodePatch.RELAY_ENABLED === "1" ? 1 : 0;
    delete nodePatch.RELAY_ENABLED;
  }
  if ("RELAY_EXIT_CONF" in nodePatch) {
    relayPatch.exit_conf_path = nodePatch.RELAY_EXIT_CONF;
    delete nodePatch.RELAY_EXIT_CONF;
  }
  if (dbAvailable(config)) {
    dbSetNodeConfig(config, nodePatch);
    const assignments = [];
    if ("enabled" in relayPatch) assignments.push(`enabled=${Number(relayPatch.enabled) ? 1 : 0}`);
    if ("client_subnet" in relayPatch) assignments.push(`client_subnet=${sqlQuote(relayPatch.client_subnet || "10.8.0.0/24")}`);
    if ("exit_conf_path" in relayPatch) assignments.push(`exit_conf_path=${sqlQuote(relayPatch.exit_conf_path || "/etc/wg-captive-relay-exit.conf")}`);
    if (assignments.length) sqliteRaw(config, `UPDATE relay_config SET ${assignments.join(", ")}, updated_at=CURRENT_TIMESTAMP WHERE id=1`);
    return;
  }
  const existing = fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE, "utf8") : "";
  const lines = existing.split(/\r?\n/);
  const seen = new Set();
  const next = lines.map((line) => {
    const match = line.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(=)(.*)$/);
    if (!match || !(match[2] in patch)) return line;
    seen.add(match[2]);
    return `${match[2]}=${shellValue(String(patch[match[2]] || ""))}`;
  });
  for (const [key, value] of Object.entries(patch)) if (!seen.has(key)) next.push(`${key}=${shellValue(String(value || ""))}`);
  fs.writeFileSync(CONFIG_FILE, next.join("\n").replace(/\n*$/, "\n"));
}

function saveEnvPatch(patch, removeKeys = []) {
  const existing = fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE, "utf8") : "";
  const remove = new Set(removeKeys);
  const lines = existing.split(/\r?\n/);
  const seen = new Set();
  const next = [];
  for (const line of lines) {
    const match = line.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(=)(.*)$/);
    if (!match) {
      if (line !== "") next.push(line);
      continue;
    }
    const key = match[2];
    if (remove.has(key)) continue;
    if (key in patch) {
      seen.add(key);
      next.push(`${key}=${shellValue(String(patch[key] || ""))}`);
    } else {
      next.push(line);
    }
  }
  for (const [key, value] of Object.entries(patch)) if (!seen.has(key)) next.push(`${key}=${shellValue(String(value || ""))}`);
  fs.writeFileSync(CONFIG_FILE, next.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
}

function passwordHash() { return loadEnvConfig().ADMIN_PASSWORD_HASH || process.env.ADMIN_PASSWORD_HASH || ""; }
function passwordHashConfigured() { return Boolean(passwordHash()); }
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("base64url");
  const key = crypto.scryptSync(String(password), salt, 64).toString("base64url");
  return `scrypt$${salt}$${key}`;
}
function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const expected = Buffer.from(parts[2], "base64url");
  const actual = crypto.scryptSync(String(password), parts[1], expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
function setInitialPassword(password) {
  saveEnvPatch({ ADMIN_PASSWORD_HASH: hashPassword(password) }, ["ADMIN_PASSWORD"]);
}
function expiredFilePath(config) { return config.EXPIRED_FILE || "/etc/wg-captive-expired.txt"; }
function wgEasyFilePath(config) { return config.WG_EASY_JSON || "/etc/wireguard/wg0.json"; }
function wgEasyContainer(config) { return config.WG_EASY_CONTAINER || ""; }
function wgEasyContainerJson(config) { return config.WG_EASY_CONTAINER_JSON || "/etc/wireguard/wg0.json"; }
function wgEasyConfPath(config) { return config.WG_EASY_CONF || "/etc/wireguard/wg0.conf"; }
function wgEasyContainerConf(config) { return config.WG_EASY_CONTAINER_CONF || "/etc/wireguard/wg0.conf"; }
function backupDirPath(config) { return config.BACKUP_DIR || "/var/backups/wg-captive"; }
function relayConfPath(config, protocol = "wireguard") {
  if (protocol === "reality") return config.RELAY_REALITY_CONF || "/etc/wg-captive-relay-reality.json";
  if (protocol === "amneziawg") return config.RELAY_AMNEZIAWG_CONF || "/etc/wg-captive-relay-awg.conf";
  return config.RELAY_EXIT_CONF || "/etc/wg-captive-relay-exit.conf";
}

function compareIp(a, b) {
  const aa = a.split(".").map(Number);
  const bb = b.split(".").map(Number);
  for (let i = 0; i < 4; i += 1) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return 0;
}

function isValidIp(ip) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split(".").every((part) => Number(part) >= 0 && Number(part) <= 255);
}

function firstIp(value) {
  if (value == null) return "";
  const match = String(value).match(/(?:^|[^0-9])((?:[0-9]{1,3}\.){3}[0-9]{1,3})(?:\/\d+)?(?:$|[^0-9])/);
  return match && isValidIp(match[1]) ? match[1] : "";
}

function extractIps(text) {
  const found = new Set();
  const regex = /(?:^|[^0-9])((?:[0-9]{1,3}\.){3}[0-9]{1,3})(?=$|[^0-9])/g;
  let match;
  while ((match = regex.exec(text))) if (isValidIp(match[1])) found.add(match[1]);
  return [...found].sort(compareIp);
}

function loadExpired(config) {
  const file = expiredFilePath(config);
  if (!fs.existsSync(file)) return [];
  return extractIps(fs.readFileSync(file, "utf8"));
}

function saveExpired(config, ips) {
  const unique = [...new Set(ips)].filter(isValidIp).sort(compareIp);
  fs.mkdirSync(path.dirname(expiredFilePath(config)), { recursive: true });
  fs.writeFileSync(expiredFilePath(config), `${unique.join("\n")}${unique.length ? "\n" : ""}`);
}

function dbUpsertClient(config, client) {
  if (!dbAvailable(config) || !isValidIp(client.ip)) return false;
  sqliteRaw(config,
    `INSERT INTO client_state(ip,name,public_key,updated_at) VALUES(${sqlQuote(client.ip)},${sqlQuote(client.name || client.ip)},${sqlQuote(client.public_key || "")},CURRENT_TIMESTAMP) ` +
    `ON CONFLICT(ip) DO UPDATE SET name=excluded.name, public_key=excluded.public_key, updated_at=CURRENT_TIMESTAMP`
  );
  return true;
}

function dbSetClientDisabled(config, ip, disabled) {
  if (!dbAvailable(config) || !isValidIp(ip)) return false;
  sqliteRaw(config,
    `INSERT INTO client_state(ip,name,disabled,updated_at) VALUES(${sqlQuote(ip)},${sqlQuote(ip)},${disabled ? 1 : 0},CURRENT_TIMESTAMP) ` +
    `ON CONFLICT(ip) DO UPDATE SET disabled=excluded.disabled, updated_at=CURRENT_TIMESTAMP`
  );
  return true;
}

function dbSetClientExpiry(config, ip, name, expiresAt) {
  if (!dbAvailable(config) || !isValidIp(ip)) return false;
  sqliteRaw(config,
    `INSERT INTO client_state(ip,name,expires_at,expired_at,updated_at) VALUES(${sqlQuote(ip)},${sqlQuote(name || ip)},${sqlQuote(expiresAt)},NULL,CURRENT_TIMESTAMP) ` +
    `ON CONFLICT(ip) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),client_state.name), expires_at=excluded.expires_at, expired_at=CASE WHEN datetime(excluded.expires_at) > datetime('now') THEN NULL ELSE client_state.expired_at END, updated_at=CURRENT_TIMESTAMP`
  );
  return true;
}

function loadDisabled(config) {
  if (!dbAvailable(config)) return [];
  return sqliteRows(config, "SELECT ip FROM client_state WHERE disabled=1 ORDER BY ip").map((row) => row.ip).filter(isValidIp);
}

function expiryIsPast(value) {
  if (!value) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.getTime() <= Date.now();
}

function blockedState(config) {
  const disabled = new Set(loadDisabled(config));
  const expiry = loadExpiry(config);
  const expired = new Set(Object.entries(expiry).filter(([, item]) => item?.expired_at).map(([ip]) => ip).filter(isValidIp));
  const blocked = [...new Set([...disabled, ...expired])].filter(isValidIp).sort(compareIp);
  saveExpired(config, blocked);
  return { disabled, expired, blocked: new Set(blocked), expiry };
}
function loadExpiry(config) {
  if (!dbAvailable(config)) return {};
  const rows = sqliteRows(config, "SELECT ip, name, expires_at, expired_at, updated_at FROM client_state WHERE expires_at IS NOT NULL AND expires_at != '' ORDER BY ip");
  return Object.fromEntries(rows.filter((row) => isValidIp(row.ip)).map((row) => [row.ip, { name: row.name || row.ip, expires_at: row.expires_at || "", expired_at: row.expired_at || "", updated_at: row.updated_at || "" }]));
}

function setClientExpiry(config, ip, expiresAt) {
  if (!isValidIp(ip)) throw new Error("Invalid IP address");
  const when = new Date(expiresAt);
  if (!Number.isFinite(when.getTime())) throw new Error("Invalid expiry time");
  const clients = loadClients(config);
  const client = clients.find((item) => item.ip === ip) || { name: ip };
  const item = { name: client.name || ip, expires_at: when.toISOString(), updated_at: new Date().toISOString() };
  if (!dbSetClientExpiry(config, ip, item.name, item.expires_at)) throw new Error("SQLite database is required");
  blockedState(config);
  return item;
}

function addMonths(date, months) {
  const next = new Date(date.getTime());
  const day = next.getDate();
  next.setMonth(next.getMonth() + months, 1);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(day, lastDay));
  return next;
}

function extendClientExpiry(config, ip, months) {
  const count = Number(months);
  if (!Number.isInteger(count) || count <= 0 || count > 120) throw new Error("Invalid extension months");
  const expiry = loadExpiry(config);
  const current = expiry[ip]?.expires_at ? new Date(expiry[ip].expires_at) : null;
  const base = current && Number.isFinite(current.getTime()) && current.getTime() > Date.now() ? current : new Date();
  return setClientExpiry(config, ip, addMonths(base, count).toISOString());
}

function markExpiredClients(config) {
  if (!dbAvailable(config)) throw new Error("SQLite database is required");
  const now = new Date().toISOString();
  const newlyExpired = sqliteRows(config,
    "SELECT ip, name, expires_at FROM client_state " +
    "WHERE expires_at IS NOT NULL AND expires_at != '' " +
    "AND datetime(expires_at) <= datetime('now') " +
    "AND (expired_at IS NULL OR expired_at = '') ORDER BY ip"
  ).filter((row) => isValidIp(row.ip));
  if (newlyExpired.length) {
    sqliteRaw(config,
      `UPDATE client_state SET expired_at=${sqlQuote(now)}, updated_at=CURRENT_TIMESTAMP ` +
      "WHERE expires_at IS NOT NULL AND expires_at != '' " +
      "AND datetime(expires_at) <= datetime('now') " +
      "AND (expired_at IS NULL OR expired_at = '')"
    );
  }
  const state = blockedState(config);
  return { checked_at: now, newly_expired: newlyExpired, blocked_users: state.blocked.size };
}

async function runExpiryCheck(config = loadConfig()) {
  const result = markExpiredClients(config);
  result.sync = await queueAgentSync();
  return result;
}

function scheduleTimes(value, fallback) {
  const items = String(value || fallback).split(",").map((item) => item.trim()).filter(Boolean);
  return items.filter((item) => /^\d{2}:\d{2}$/.test(item));
}
function valuesFromObjectOrArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return Object.values(value);
  return [];
}

function readWgEasyJson(config, strict = false) {
  const file = wgEasyFilePath(config);
  if (wgEasyContainer(config)) {
    try {
      return execFileSync("docker", ["exec", wgEasyContainer(config), "cat", wgEasyContainerJson(config)], { encoding: "utf8", timeout: 5000 });
    } catch {
      if (strict) throw new Error("Cannot read wg-easy data from its configured container; backup cancelled");
      if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
      return "";
    }
  }
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  if (strict) throw new Error("Cannot read wg-easy JSON file; backup cancelled");
  return "";
}

function readWgEasyConf(config) {
  const file = wgEasyConfPath(config);
  if (wgEasyContainer(config)) {
    try {
      return execFileSync("docker", ["exec", wgEasyContainer(config), "cat", wgEasyContainerConf(config)], { encoding: "utf8", timeout: 5000 });
    } catch {
      if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
      return "";
    }
  }
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  return "";
}

function parseWgConfClients(text) {
  if (!text) return [];
  const clients = [];
  let peer = null;
  let lastComment = "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      lastComment = trimmed.replace(/^#+\s*/, "").trim();
      continue;
    }
    if (/^\[Peer\]$/i.test(trimmed)) {
      if (peer?.ip) clients.push(peer);
      peer = { name: lastComment || "", ip: "", enabled: true, updated_at: "", public_key: "" };
      lastComment = "";
      continue;
    }
    if (!peer) continue;
    const match = trimmed.match(/^([^=]+)=(.*)$/);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (key === "publickey") peer.public_key = value;
    if (key === "allowedips") peer.ip = firstIp(value);
  }
  if (peer?.ip) clients.push(peer);
  return clients.map((client, index) => ({ ...client, name: client.name || client.ip, source_order: index })).filter((client) => isValidIp(client.ip));
}

function parseWgEasyJsonClients(data) {
  const rawClients = [...valuesFromObjectOrArray(data.clients), ...valuesFromObjectOrArray(data.peers)];
  const clients = [];
  for (const raw of rawClients) {
    if (!raw || typeof raw !== "object") continue;
    const ip = firstIp(raw.address || raw.ip || raw.allowedIPs || raw.allowedIps || raw.allowed_ip || raw.allowed_ip_address);
    if (!ip) continue;
    clients.push({
      name: String(raw.name || raw.username || raw.id || raw.clientId || ip),
      ip,
      enabled: raw.enabled !== false,
      updated_at: raw.updatedAt || raw.updated_at || raw.createdAt || raw.created_at || "",
      public_key: raw.publicKey || raw.public_key || "",
    });
  }
  return clients.map((client, index) => ({ ...client, source_order: index }));
}

function loadWgEasyClientSnapshot(config) {
  const rawJson = readWgEasyJson(config);
  if (rawJson) {
    try { const data = JSON.parse(rawJson); if (data && typeof data === "object" && (Object.prototype.hasOwnProperty.call(data, "clients") || Object.prototype.hasOwnProperty.call(data, "peers"))) return { available: true, clients: parseWgEasyJsonClients(data), source: "wg0.json" }; } catch {}
  }
  const rawConf = readWgEasyConf(config);
  if (rawConf) return { available: true, clients: parseWgConfClients(rawConf), source: "wg0.conf" };
  return { available: false, clients: [], source: "" };
}

function loadWgEasyClients(config) {
  return loadWgEasyClientSnapshot(config).clients;
}

function syncWgEasyClientsToDb(config) {
  const snapshot = loadWgEasyClientSnapshot(config);
  const clients = snapshot.clients;
  if (!snapshot.available || !dbAvailable(config)) return { ...snapshot, missing: [] };
  const statements = [
    "UPDATE client_state SET source_present=0, source_missing_at=COALESCE(source_missing_at,CURRENT_TIMESTAMP)",
    ...clients.map((client) => (
      `INSERT INTO client_state(ip,name,public_key,source_order,source_present,source_missing_at,updated_at) VALUES(${sqlQuote(client.ip)},${sqlQuote(client.name || client.ip)},${sqlQuote(client.public_key || "")},${Number.isInteger(client.source_order) ? client.source_order : 999999},1,NULL,CURRENT_TIMESTAMP) ` +
      "ON CONFLICT(ip) DO UPDATE SET name=excluded.name, public_key=excluded.public_key, source_order=excluded.source_order, source_present=1, source_missing_at=NULL, updated_at=CURRENT_TIMESTAMP"
    )),
  ];
  sqliteRaw(config, `BEGIN IMMEDIATE;\n${statements.join(";\n")};\nCOMMIT;`);
  const missing = sqliteRows(config, "SELECT ip, name, source_missing_at FROM client_state WHERE source_present=0 ORDER BY source_order, ip").filter((row) => isValidIp(row.ip));
  return { ...snapshot, missing };
}

function loadDbClients(config) {
  if (!dbAvailable(config)) return [];
  return sqliteRows(config, "SELECT ip, name, public_key, disabled, expires_at, source_order, source_present, source_missing_at, updated_at FROM client_state ORDER BY source_present DESC, source_order ASC, rowid ASC, ip ASC").filter((row) => isValidIp(row.ip));
}

function dbDeleteMissingClient(config, ip) {
  if (!dbAvailable(config) || !isValidIp(ip)) return false;
  const row = sqliteRows(config, `SELECT ip, source_present FROM client_state WHERE ip=${sqlQuote(ip)} LIMIT 1`)[0];
  if (!row) return false;
  if (Number(row.source_present) !== 0) throw new Error("Client still exists in WireGuard source");
  sqliteRaw(config, `BEGIN IMMEDIATE; DELETE FROM captive_redirect_tokens WHERE client_ip=${sqlQuote(ip)}; DELETE FROM client_state WHERE ip=${sqlQuote(ip)}; COMMIT;`);
  blockedState(config);
  return true;
}
function loadClients(config) {
  const sourceSync = syncWgEasyClientsToDb(config);
  const wgClients = sourceSync.clients;
  const state = blockedState(config);
  const byIp = new Map();
  const dbClients = loadDbClients(config);
  if (dbClients.length) {
    for (const row of dbClients) byIp.set(row.ip, { name: row.name || row.ip, ip: row.ip, enabled: true, updated_at: row.updated_at || "", public_key: row.public_key || "", source_order: Number(row.source_order ?? 999999), source_present: Number(row.source_present) !== 0, source_missing_at: row.source_missing_at || "" });
  } else {
    for (const client of wgClients) byIp.set(client.ip, client);
  }
  for (const ip of state.blocked) if (!byIp.has(ip)) byIp.set(ip, { name: ip, ip, enabled: true, updated_at: "", public_key: "" });
  for (const ip of Object.keys(state.expiry)) if (isValidIp(ip) && !byIp.has(ip)) byIp.set(ip, { name: state.expiry[ip]?.name || ip, ip, enabled: true, updated_at: "", public_key: "" });
  return [...byIp.values()].sort((a, b) => Number(a.source_present === false) - Number(b.source_present === false) || (Number(a.source_order ?? 999999) - Number(b.source_order ?? 999999)) || compareIp(a.ip, b.ip)).map((client) => {
    const item = state.expiry[client.ip] || {};
    const disabled = state.disabled.has(client.ip);
    const expired = state.expired.has(client.ip);
    const status = disabled ? "disabled" : (expired ? "expired" : "active");
    return { ...client, source_present: client.source_present !== false, source_missing_at: client.source_missing_at || "", expires_at: item.expires_at || "", expired_at: item.expired_at || "", captive: status !== "active", disabled, expired, status };
  });
}

function setCaptive(config, ip, captive) {
  if (!dbSetClientDisabled(config, ip, Boolean(captive))) throw new Error("SQLite database is required");
  blockedState(config);
}
function execFilePromise(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 30000, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        const cleanError = String(stderr || error.message || "Command failed").trim();
        if (cleanError) error.message = cleanError.replace(/^wg-captive-agent:\s*/i, "");
        reject(error);
      } else resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function runAgentSync() {
  return new Promise((resolve) => {
    try {
      execFile(AGENT_BIN, ["sync"], { timeout: 15000 }, (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout || "").trim(), stderr: String(stderr || error?.message || "").trim() }));
    } catch (error) {
      resolve({ ok: false, stdout: "", stderr: error.message });
    }
  });
}

function queueAgentSync() {
  syncQueue = syncQueue.catch(() => {}).then(() => runAgentSync());
  return syncQueue;
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function createBackup(config, sendTelegram = true) {
  const wg0Content = readWgEasyJson(config, true);
  try {
    const data = JSON.parse(wg0Content);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
  } catch { throw new Error("Invalid wg-easy JSON data; backup cancelled"); }
  const backupDir = backupDirPath(config);
  fs.mkdirSync(backupDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-captive-backup-"));
  let metadata;
  const backupName = `wg-captive-${config.SERVER_NAME || os.hostname()}-${timestamp()}-${crypto.randomBytes(4).toString("hex")}.tar.gz`.replace(/[^A-Za-z0-9_.-]/g, "_");
  const backupPath = path.join(backupDir, backupName);
  try {
    const state = blockedState(config);
    const blocked = [...state.blocked].sort(compareIp);
    const disabled = [...state.disabled].sort(compareIp);
    const expiredUsers = [...state.expired].sort(compareIp);
    fs.writeFileSync(path.join(workDir, "wg0.json"), wg0Content, { mode: 0o600 });
    const dbPath = stateDbPath(config);
    const dbBackupName = "state-db";
    if (fs.existsSync(dbPath)) execFileSync("sqlite3", [dbPath, `.backup '${path.join(workDir, dbBackupName).replace(/'/g, "''")}'`], { timeout: 5000 });
    metadata = {
      server_name: config.SERVER_NAME || os.hostname(),
      server_ip: config.SERVER_PUBLIC_IP || "",
      backup_time: new Date().toISOString(),
      blocked_users: blocked.length,
      disabled_users: disabled.length,
      expired_users: expiredUsers.length,
      wg_easy_json: wgEasyFilePath(config),
      expired_file: expiredFilePath(config),
      state_db: stateDbPath(config),
    };
    fs.writeFileSync(path.join(workDir, "metadata"), `${JSON.stringify(metadata, null, 2)}\n`);

    const backupFiles = ["metadata", "wg0.json"];
    if (fs.existsSync(path.join(workDir, "state-db"))) backupFiles.push("state-db");
    fs.closeSync(fs.openSync(backupPath, "wx", 0o600));
    await execFilePromise("tar", ["-czf", backupPath, "-C", workDir, ...backupFiles]);
    fs.chmodSync(backupPath, 0o600);
  } catch (error) {
    fs.rmSync(backupPath, { force: true });
    throw error;
  } finally { fs.rmSync(workDir, { recursive: true, force: true }); }

  let telegram = { ok: false, skipped: true };
  if (sendTelegram && config.TELEGRAM_BACKUP_ENABLED !== "0") {
    if (config.BACKUP_DELIVERY === "portal") telegram = await uploadBackup(config, backupPath);
    else if (config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID) telegram = await sendTelegramBackup(config, backupPath, metadata);
  }
  return { path: backupPath, metadata, telegram };
}
function sendTelegramBackup(config, filePath, metadata) {
  return new Promise((resolve) => {
    const boundary = `----wg-captive-${crypto.randomBytes(12).toString("hex")}`;
    const file = fs.readFileSync(filePath);
    const filename = path.basename(filePath);
    const caption = `wg-captive backup\n${JSON.stringify(metadata, null, 2)}`;
    const parts = [];
    function field(name, value) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    field("chat_id", config.TELEGRAM_CHAT_ID);
    field("caption", caption);
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${filename}"\r\nContent-Type: application/gzip\r\n\r\n`));
    parts.push(file);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const body = Buffer.concat(parts);
    const req = https.request({
      method: "POST",
      hostname: "api.telegram.org",
      path: `/bot${config.TELEGRAM_BOT_TOKEN}/sendDocument`,
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
      timeout: 30000,
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data.slice(0, 500) }));
    });
    req.on("error", (error) => resolve({ ok: false, error: error.message }));
    req.write(body);
    req.end();
  });
}

async function restoreBackup(config, archiveBuffer) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-captive-restore-"));
  const archive = path.join(workDir, "restore.tar.gz");
  try {
    fs.writeFileSync(archive, archiveBuffer, { mode: 0o600 });
    await execFilePromise("tar", ["-xzf", archive, "-C", workDir]);
    const wg0File = path.join(workDir, "wg0.json");
    const stateDbFile = path.join(workDir, "state-db");
    if (!fs.existsSync(stateDbFile)) throw new Error("Backup does not contain SQLite state-db");
    if (!fs.lstatSync(stateDbFile).isFile()) throw new Error("Backup state-db must be a regular file");
    const candidate = { ...config, STATE_DB: stateDbFile };
    const previousInitPath = dbInitPath;
    try {
      if (sqliteRaw(candidate, "PRAGMA quick_check;").trim() !== "ok") throw new Error("Backup database integrity check failed");
      const tables = new Set(sqliteRows(candidate, "SELECT name FROM sqlite_master WHERE type='table'").map(row => row.name));
      if (!["client_state", "node_config", "relay_config"].every(name => tables.has(name))) throw new Error("Backup does not contain a captive state database");
      // Check migrations on the temporary candidate, never on the running database.
      dbInitPath = "";
      initDb(candidate);
    } finally { dbInitPath = previousInitPath; }
    if (fs.existsSync(AGENT_BIN)) await runRelayAction("relay-disable");
    const dbPath = stateDbPath(config);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    // SQLite's restore transaction also handles WAL and avoids a partial file copy.
    execFileSync("sqlite3", [dbPath, `.restore '${stateDbFile.replace(/'/g, "''")}'`], { timeout: 10000 });
    fs.chmodSync(dbPath, 0o600);
    dbInitPath = "";
    initDb(config);
    const restoredConfig = loadConfig();
    const relay = dbRelayFull(restoredConfig);
    for (const protocol of ["wireguard", "amneziawg", "reality"]) {
      const content = relay?.[protocol === "wireguard" ? "exit_conf" : `${protocol}_conf`];
      const file = relayConfPath(restoredConfig, protocol);
      if (content) saveRelayConfigFile(restoredConfig, content, protocol);
      else if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    blockedState(config);
    const restored = { state_db: true, wg0_json_present: fs.existsSync(wg0File), wg0_json_restored: false };
    const sync = await queueAgentSync();
    const relayResult = relay?.enabled ? await runRelayAction("relay-enable") : null;
    return { ...restored, sync, relay: relayResult };
  } finally { fs.rmSync(workDir, { recursive: true, force: true }); }
}
function normalizeWireGuardConfig(content) {
  let text = content.toString("utf8").trim();
  if (text.includes("\\n")) text = text.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
  const lines = text.split(/\r?\n/);
  const result = [];
  let inInterface = false;
  let tableFound = false;
  for (const line of lines) {
    const stripped = line.trim();
    if (stripped === "[Interface]") {
      inInterface = true;
      tableFound = false;
      result.push(line);
      continue;
    }
    if (stripped === "[Peer]") {
      if (inInterface && !tableFound) result.push("Table = off");
      inInterface = false;
      result.push(line);
      continue;
    }
    if (inInterface && stripped.toLowerCase().startsWith("table")) {
      result.push("Table = off");
      tableFound = true;
      continue;
    }
    result.push(line);
  }
  if (inInterface && !tableFound) result.push("Table = off");
  return `${result.join("\n").trim()}\n`;
}

function dbRelayFull(config) {
  if (!dbAvailable(config)) return null;
  return sqliteRows(config, "SELECT * FROM relay_config WHERE id=1")[0] || null;
}

function saveRelayConfigFile(config, content, protocol = "wireguard") {
  const file = relayConfPath(config, protocol);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return file;
}

function dbSetRelayExitConfig(config, file, content, protocol = "wireguard") {
  if (!dbAvailable(config)) return false;
  const prefix = protocol === "wireguard" ? "exit" : protocol;
  const timestampColumn = protocol === "wireguard" ? "imported_at" : `${protocol}_imported_at`;
  sqliteRaw(config, `UPDATE relay_config SET ${prefix}_conf_path=${sqlQuote(file)}, ${prefix}_conf=${sqlQuote(content)}, ${timestampColumn}=${sqlQuote(new Date().toISOString())}, updated_at=CURRENT_TIMESTAMP WHERE id=1`);
  return true;
}

function relayStatusFields(text) {
  const fields = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = line.match(/^\s*([a-z_]+):\s*(.*)$/);
    if (match) fields[match[1]] = match[2].trim();
  }
  return fields;
}

function relayRuntime(status) {
  const fields = relayStatusFields(status);
  const detail = label => String(status || "").match(new RegExp(`^\\s*${label}:\\s*(.+)$`, "m"))?.[1] || "";
  return { interface: fields.relay_exit_if || fields.interface || "", client_subnet: fields.relay_client_subnet || "",
    endpoint: detail("endpoint"), handshake: detail("latest handshake"), transfer: detail("transfer") };
}

function readWatchdogHealth(config) {
  const observed_at = Math.floor(Date.now() / 1000);
  let intent = "", fields = {};
  try { intent = fs.readFileSync(config.RELAY_TUNNEL_FLAG || process.env.RELAY_TUNNEL_FLAG || "/etc/wg-captive-relay-tunnel.state", "utf8").trim(); } catch {}
  try { fields = relayStatusFields(fs.readFileSync(config.RELAY_HEALTH_FILE || process.env.RELAY_HEALTH_FILE || "/run/wg-captive-agent/relay-health", "utf8")); } catch {}
  const protocol = intent.split(":")[1] || "";
  const enabled = intent.startsWith(`enabled:${protocol}:`);
  const integer = key => /^\d+$/.test(fields[key] || "") && Number.isSafeInteger(Number(fields[key])) ? Number(fields[key]) : 0;
  const last_check = integer("watchdog_last_check");
  const available = enabled && ["wireguard", "amneziawg"].includes(protocol) &&
    fields.watchdog_generation === intent && fields.watchdog_protocol === protocol &&
    /^[a-z_]{1,40}$/.test(fields.watchdog_state || "") && last_check > 0;
  return { protocol, enabled, available, observed_at,
    state: available ? fields.watchdog_state : "unknown",
    failures: available ? integer("watchdog_failures") : 0,
    reconnects: available ? integer("watchdog_reconnects") : 0,
    last_check: available ? last_check : 0,
    last_restart: available ? integer("watchdog_last_restart") : 0,
    history_error: available && fields.watchdog_history_error === "1",
    stale: available && (observed_at - last_check > 120 || last_check > observed_at + 30) };
}

function relayHistorySummary(config, protocol = config.RELAY_PROTOCOL || "wireguard") {
  const now = Math.floor(Date.now() / 1000);
  if (!["wireguard", "amneziawg"].includes(protocol)) return { available: false, supported: false };
  try {
    const row = sqliteRows(config, relayHistory.summarySql(protocol, now))[0];
    return { available: Boolean(row?.tracking_since), supported: true, protocol, window_start: now - 86400,
      observed_at: now, tracking_since: row?.tracking_since || 0, last_seen: row?.last_seen || 0,
      outages: Number(row?.outages || 0), auto_recovered: Number(row?.auto_recovered || 0), ongoing: Number(row?.ongoing || 0),
      downtime_seconds: Number(row?.downtime_seconds || 0), recent: JSON.parse(row?.recent || "[]") };
  } catch { return { available: false, supported: true, error: true, protocol }; }
}

function relayProtocols(config) {
  return config.RELAY_AWG_ENABLED === "0" ? ["wireguard", "reality"] : ["wireguard", "amneziawg", "reality"];
}

function requireRelayProtocol(config, protocol) {
  if (!relayProtocols(config).includes(protocol)) throw new Error("Install relay AWG using installer option 2 first");
}

function relayStatus(config) {
  const relay = dbRelayFull(config);
  const protocol = relayProtocol(relay?.protocol || "wireguard");
  const profiles = {};
  for (const type of ["wireguard", "amneziawg", "reality"]) {
    const file = relayConfPath(config, type);
    let content = relay?.[type === "wireguard" ? "exit_conf" : `${type}_conf`] || "";
    try {
      if (!content && fs.existsSync(file)) content = fs.readFileSync(file, "utf8");
      if (content && !fs.existsSync(file)) saveRelayConfigFile(config, content, type);
    } catch {}
    profiles[type] = { protocol: type, conf_path: file, imported: Boolean(content), exit_config: type === "reality" ? "" : content, updated_at: relay?.[type === "wireguard" ? "imported_at" : `${type}_imported_at`] || "" };
    if (type === "reality" && content) {
      try {
        const { address, port, sni, fingerprint } = JSON.parse(normalizeRealityConfig(content));
        profiles[type].endpoint = { address, port, sni, fingerprint };
      } catch { profiles[type].imported = false; }
    }
  }
  let status = "";
  try {
    if (fs.existsSync(AGENT_BIN)) status = execFileSync(AGENT_BIN, ["relay-status"], { encoding: "utf8", timeout: 5000 });
  } catch (error) {
    status = String(error.stderr || error.stdout || error.message || "").trim();
  }
  const tunnelUp = /^tunnel:\s*UP/im.test(status);
  const routeEnabled = /^route:\s*ENABLED/im.test(status);
  const tunnelRunning = tunnelUp || /^(?:amneziawg|reality)_service:\s*(active|activating|deactivating)\b/im.test(status);
  return { ...profiles[protocol], protocol, profiles, available_protocols: relayProtocols(config), enabled: routeEnabled, route_enabled: routeEnabled, route_requested: /^route_requested:\s*yes/im.test(status), tunnel_up: tunnelUp, tunnel_running: tunnelRunning, status,
    runtime: relayRuntime(status), health: readWatchdogHealth(config), history: relayHistorySummary(config, protocol) };
}

function runRelayAction(action, protocol) {
  const allowed = new Set(["relay-enable", "relay-disable", "relay-delete-config", "relay-tunnel-up", "relay-tunnel-down", "relay-restart", "relay-on", "relay-off", "relay-restore", "relay-select", "relay-reality-test"]);
  if (!allowed.has(action)) throw new Error("Invalid relay action");
  const config = loadConfig();
  if (!["relay-select", "relay-disable", "relay-tunnel-down", "relay-off", "relay-delete-config"].includes(action)) requireRelayProtocol(config, config.RELAY_PROTOCOL || "wireguard");
  const args = [action];
  if (action === "relay-select") { requireRelayProtocol(config, relayProtocol(protocol)); args.push(protocol); }
  return execFilePromise(AGENT_BIN, args, { timeout: 45000 });
}

function queueRelayOperation(operation, { wait = true } = {}) {
  if (!wait && relayOperationsPending) return Promise.reject(new Error("Another relay operation is running; retry when it finishes"));
  relayOperationsPending++;
  const pending = relayQueue.catch(() => {}).then(operation);
  relayQueue = pending;
  return pending.finally(() => { relayOperationsPending--; });
}

async function applyRelayEnabled(enabled) {
  const result = await runRelayAction(enabled ? "relay-on" : "relay-off");
  saveConfigPatch({ RELAY_ENABLED: enabled ? "1" : "0" });
  return result;
}

async function importRelayConf(config, content, protocol = "wireguard") {
  relayProtocol(protocol);
  requireRelayProtocol(config, protocol);
  const current = relayStatus(config);
  if (current.protocol === protocol && (current.tunnel_running || current.route_enabled || current.route_requested)) throw new Error("Stop this tunnel and route before replacing its config");
  const text = protocol === "reality" ? normalizeRealityConfig(content) : protocol === "amneziawg" ? normalizeAmneziaConfig(content) : normalizeWireGuardConfig(content);
  if (protocol === "wireguard" && (!text || !/^\s*\[Interface\]/m.test(text) || !/^\s*\[Peer\]/m.test(text))) throw new Error("Invalid WireGuard .conf file");
  const file = saveRelayConfigFile(config, text, protocol);
  dbSetRelayExitConfig(config, file, text, protocol);
  return relayStatus(loadConfig());
}
function parseMultipart(req, body, fieldName = "backup") {
  const type = req.headers["content-type"] || "";
  const match = type.match(/boundary=(.+)$/);
  if (!match) return null;
  const boundary = Buffer.from(`--${match[1]}`);
  const chunks = [];
  let start = body.indexOf(boundary);
  while (start !== -1) {
    const next = body.indexOf(boundary, start + boundary.length);
    if (next === -1) break;
    const part = body.slice(start + boundary.length + 2, next - 2);
    const sep = part.indexOf(Buffer.from("\r\n\r\n"));
    if (sep !== -1) {
      const headers = part.slice(0, sep).toString("utf8");
      const content = part.slice(sep + 4);
      if (headers.includes(`name="${fieldName}"`)) chunks.push(content);
    }
    start = next;
  }
  return chunks[0] || null;
}

function readBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => { chunks.push(chunk); size += chunk.length; if (size > 100 * 1024 * 1024) reject(new Error("Request body too large")); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; if (body.length > 1024 * 1024) reject(new Error("Request body too large")); });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function parseCookies(req) {
  const cookies = {};
  for (const item of String(req.headers.cookie || "").split(";")) {
    const index = item.indexOf("=");
    if (index === -1) continue;
    cookies[item.slice(0, index).trim()] = decodeURIComponent(item.slice(index + 1));
  }
  return cookies;
}

function sessionSecret() { return process.env.ADMIN_SESSION_SECRET || crypto.createHash("sha256").update(`${passwordHash()}:${CONFIG_FILE}`).digest("hex"); }
function makeSessionToken() { return crypto.createHmac("sha256", sessionSecret()).update("admin").digest("hex"); }
function isAuthenticated(req) { return passwordHashConfigured() && parseCookies(req).wg_captive_admin === makeSessionToken(); }
function bearerToken(req) {
  const match = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}
function isApiAuthenticated(req, config) {
  const token = config.ADMIN_API_TOKEN || process.env.ADMIN_API_TOKEN || "";
  const bearer = bearerToken(req);
  if (token && bearer === token) return true;
  if (bearer && dbApiTokenMatches(config, bearer)) return true;
  return isAuthenticated(req);
}
function noStoreHeaders(extra = {}) { return { "Cache-Control": "no-store, no-cache, max-age=0, must-revalidate", Pragma: "no-cache", Expires: "0", ...extra }; }
function sendHtml(res, status, body) { res.writeHead(status, noStoreHeaders({ "Content-Type": "text/html; charset=utf-8" })); res.end(body); }
function sendJson(res, status, body) { res.writeHead(status, noStoreHeaders({ "Content-Type": "application/json; charset=utf-8" })); res.end(JSON.stringify(body)); }
function redirect(res, location) { res.writeHead(303, noStoreHeaders({ Location: location })); res.end(); }
function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (char) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#039;" }[char])); }
function faviconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="1"><stop stop-color="#22d3ee"/><stop offset="1" stop-color="#2f6df6"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="#0b1220"/><rect x="6" y="6" width="52" height="52" rx="12" fill="#101827" stroke="#1e3449" stroke-width="2"/><text x="32" y="39" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="900" fill="url(#g)">WG</text><circle cx="49" cy="16" r="5" fill="#20c76a"/></svg>`;
}

function page(title, content) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="alternate icon" href="/favicon.ico"><style>${css()}</style></head><body>${content}</body></html>`;
}

function loginTitle() { return `<h1 class="login-title"><span class="login-logo" aria-hidden="true">${faviconSvg()}</span><span>WireGuard Admin</span></h1>`; }
function loginPage(message = "") {
  return page("WireGuard Admin", `<main class="login-shell"><form class="login-card" method="post" action="/login">${loginTitle()}${message ? `<div class="alert">${escapeHtml(message)}</div>` : ""}<input type="password" name="password" placeholder="Password" autofocus><button type="submit">Login</button></form></main><script>window.addEventListener("pageshow",()=>{fetch("/api/state",{cache:"no-store"}).then((res)=>{if(res.ok)location.replace("/")}).catch(()=>{})});</script>`);
}
function setupPasswordPage(message = "") {
  return page("Create Password", `<main class="login-shell"><form class="login-card" method="post" action="/login">${loginTitle()}<p>Create admin password for this server.</p>${message ? `<div class="alert">${escapeHtml(message)}</div>` : ""}<input type="password" name="password" placeholder="New password" autofocus><input type="password" name="password_confirm" placeholder="Confirm password"><button type="submit">Create password</button></form></main>`);
}

function relayPanel() {
  return `<section id="relayTab" class="settings hidden">
<style>.relay-protocols{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--line);margin-bottom:18px;padding-bottom:8px}.relay-protocols button{border:0;border-bottom:2px solid transparent;background:transparent;color:var(--muted);padding:10px 16px;font:inherit;font-weight:750;cursor:pointer}.relay-protocols button.active{border-color:#20c76a;color:#f8fafc}.relay-profile-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px}.relay-profile-head strong{font-size:18px}.relay-profile-head span{color:var(--muted);font-size:13px}.relay-profile-meta{display:grid;gap:5px}.relay-select-btn{max-width:100%;white-space:normal}.relay-import{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.relay-import input{min-width:0;max-width:100%;flex:1 1 200px}.relay-import button{flex:0 0 auto}.relay-status-grid pre{overflow-wrap:anywhere}button:disabled{opacity:.5;cursor:not-allowed}@media(max-width:500px){.relay-op-row{flex-wrap:wrap;gap:12px}.relay-op-actions{margin-left:auto}.relay-protocols button{padding:10px}.relay-import button{flex:1 1 auto}}</style>
<div class="relay-toolbar"><div class="relay-overview"><div class="relay-overview-copy"><h1>Relay</h1><p id="relayActiveLabel" role="status"></p></div><div class="relay-master-control"><label class="switch relay-master-switch" title="Toggle relay"><input type="checkbox" id="RELAY_MASTER" aria-label="Toggle relay routing"><span class="slider"></span></label></div></div>
<div class="relay-protocols" role="tablist" aria-label="Tunnel protocol"><button type="button" role="tab" data-relay-protocol="wireguard">WireGuard UDP</button><button type="button" role="tab" data-relay-protocol="amneziawg" hidden>AmneziaWG UDP</button><button type="button" role="tab" data-relay-protocol="reality">Xray REALITY</button></div>
</div>
<div class="relay-config-surface">
<div class="relay-profile-head"><div class="relay-profile-meta"><strong id="relayProfileTitle"></strong><span id="relayProfileState"></span></div><button type="button" id="relaySelectBtn" class="ghost relay-select-btn">Use this tunnel</button></div>
<div class="backup-panel" id="relayFilePanel"><form id="relayImportForm" class="relay-import" enctype="multipart/form-data"><input type="file" id="relayConfFile" name="relayConf" accept=".conf,text/plain"><button type="submit" class="ghost" id="relayImportBtn">Import .conf</button><button type="button" id="relayDeleteConfigBtn" class="ghost danger">Delete config</button></form></div>
<style>.reality-panel{padding:14px 0 18px;border-top:1px solid var(--line)}.reality-panel h2{font-size:16px;margin:0 0 12px}.reality-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:12px 0}.reality-fields label,.reality-panel>label{display:grid;gap:6px;min-width:0;font-size:13px;color:var(--muted)}.reality-fields input,.reality-fields select,.reality-panel select{min-width:0;width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:7px;color:var(--text);background:#0b1421;font:inherit}.reality-wide{grid-column:1/-1}.reality-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.reality-toolbar output{overflow-wrap:anywhere;color:var(--muted)}.reality-summary{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 16px;margin:0 0 14px;font-size:13px}.reality-summary dt{color:var(--muted)}.reality-summary dd{margin:0;overflow-wrap:anywhere}.reality-panel fieldset{border:0;padding:0;margin:0;min-width:0}@media(max-width:540px){.reality-fields{grid-template-columns:minmax(0,1fr)}}</style>
<style>#relayFilePanel.hidden,#relayRawConfig.hidden,#realityForm.hidden,#realityTestBar.hidden{display:none}.relay-status-grid.reality-runtime{grid-template-columns:minmax(0,1fr)}</style>
<form id="realityForm" class="reality-panel hidden" autocomplete="off">
  <h2>VLESS / REALITY / Vision</h2>
  <dl id="realitySummary" class="reality-summary"></dl>
  <fieldset id="realityFields">
    <div class="reality-fields"><label class="reality-wide">VLESS link<input name="link" type="password" placeholder="vless://..." maxlength="8192" required></label></div>
  </fieldset>
  <div class="reality-toolbar"><button id="realityEdit" type="button" class="ghost" aria-controls="realityFields">Edit profile</button><button id="realitySave" type="submit" class="primary">Save profile</button><button id="realityDelete" type="button" class="ghost danger">Delete profile</button></div>
</form>
</div>
<div class="relay-ops"><div class="relay-op-row"><div><strong>Tunnel</strong><span id="relayTunnelLabel"></span></div><div class="relay-op-actions"><button class="ghost relay-action" data-action="relay-restart">Restart</button><label class="switch relay-switch" title="Toggle tunnel"><input type="checkbox" id="RELAY_TUNNEL" aria-label="Toggle tunnel"><span class="slider"></span></label></div></div><div class="relay-op-row"><div><strong>Route</strong><span>Traffic forwarding</span></div><label class="switch relay-switch" title="Toggle route"><input type="checkbox" id="RELAY_ROUTE" aria-label="Toggle route"><span class="slider"></span></label></div></div>
<style>
#relayTab .relay-toolbar{display:grid;grid-template-columns:minmax(280px,1fr) minmax(390px,1.4fr);gap:16px;align-items:center;margin:0 0 14px;padding:16px 20px;border:1px solid #263b54;border-radius:14px;background:linear-gradient(120deg,#172b42,#101c30 70%);box-shadow:inset 0 1px 0 #ffffff0a}
#relayTab .relay-overview{display:flex;align-items:center;justify-content:space-between;gap:16px;min-width:0}
#relayTab .relay-overview-copy{min-width:0}#relayTab .relay-overview h1{margin:0 0 4px;font-size:25px;line-height:1.2}#relayTab .relay-overview p{margin:0;color:#a8bfd8;font-size:13px;line-height:1.45;overflow-wrap:anywhere}
#relayTab .relay-master-control{display:flex;align-items:center;flex-shrink:0}
#relayTab .relay-protocols{display:flex;flex-wrap:nowrap;gap:5px;padding:5px;margin:0;min-width:0;overflow-x:auto;border:1px solid #25364e;border-radius:12px;background:#091422;scrollbar-width:thin}
#relayTab .relay-protocols button{flex:1 0 auto;min-height:40px;padding:9px 14px;border:1px solid transparent;border-radius:8px;color:#a8b8cb;font-size:14px;white-space:nowrap;transition:background .16s,border-color .16s,color .16s}
#relayTab .relay-protocols button.active{color:#eefcf7;background:#17382f;border-color:#2b6b56;box-shadow:inset 0 1px 0 #ffffff0b}
#relayTab .relay-protocols button:focus-visible,#relayTab .relay-select-btn:focus-visible,#relayTab .relay-import button:focus-visible{outline:2px solid #73c8ff;outline-offset:2px}
#relayTab .relay-config-surface{display:grid;grid-template-columns:minmax(220px,1fr) minmax(0,2fr);gap:14px 18px;align-items:center;padding:16px 20px;border:1px solid #26364e;border-radius:14px;background:#0c1829}
#relayTab .relay-profile-head{margin:0;min-width:0}#relayTab .relay-profile-head strong{font-size:18px}#relayTab .relay-profile-head span{color:#9fb1c8;font-size:13px}
#relayTab .relay-select-btn{min-height:42px;padding:9px 14px;font-size:14px}#relayTab .relay-import{gap:10px}#relayTab .relay-import input[type=file]{min-height:44px;padding:7px;border:1px solid #2c3c52;border-radius:9px;background:#091320;color:#aabbd1;font-size:14px}
#relayTab .relay-import input[type=file]::file-selector-button{margin-right:11px;padding:7px 10px;border:1px solid #344b65;border-radius:6px;background:#1b2d43;color:#e7f0fd;font:inherit;font-weight:700;cursor:pointer}
#relayTab .relay-import button{min-height:42px;padding:9px 12px;font-size:14px}#relayTab .reality-panel{grid-column:1/-1;border-top:1px solid #26364e;padding:14px 0 0}
#relayTab .relay-ops{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:12px}#relayTab .relay-op-row{min-width:0;align-items:center;min-height:70px;padding:12px 14px;border-radius:12px;background:#0c1829;box-shadow:none}
#relayTab .relay-op-row strong{font-size:15px}#relayTab .relay-op-row span:not(.slider){font-size:12px}#relayTab .relay-op-actions{min-width:0;gap:12px}#relayTab .relay-op-actions button{padding:9px 12px;font-size:14px}
@media(max-width:1000px){#relayTab .relay-toolbar{grid-template-columns:1fr}#relayTab .relay-config-surface{grid-template-columns:1fr}}
@media(max-width:650px){#relayTab .relay-toolbar{padding:16px}#relayTab .relay-config-surface{padding:15px}#relayTab .relay-ops{grid-template-columns:1fr}#relayTab .relay-op-actions{align-self:center}#relayTab .relay-import input[type=file]{flex-basis:100%}#relayTab .relay-import button{flex:1 1 auto}}
@media(prefers-reduced-motion:reduce){#relayTab .relay-protocols button{transition:none}}
.relay-import{min-width:0;width:100%}.relay-import input[type=file]{width:100%;min-width:0}
.relay-status-grid>.relay-card{min-width:0;border-radius:8px;box-shadow:none}
.relay-status-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}
.relay-status-head h2{margin:0;line-height:1.3;font-size:15px}
#relayRefreshBtn{display:grid;place-items:center;width:34px;height:34px;flex:0 0 34px;padding:0;border-radius:6px;font-size:22px;line-height:1}
.relay-health-banner{padding:4px 0 14px;border-bottom:1px solid var(--line);margin-bottom:14px}
.relay-health-banner small{display:block;color:var(--muted);font-size:12px;margin-bottom:5px}
.relay-health-banner strong{display:flex;align-items:center;gap:9px;font-size:18px;line-height:1.35;overflow-wrap:anywhere}
.relay-health-banner strong:before{content:'';width:8px;height:8px;flex:0 0 8px;border-radius:50%;background:currentColor}
.relay-health-banner.good strong{color:#55dfa0}.relay-health-banner.warn strong{color:#f5c86b}.relay-health-banner.bad strong{color:#ff8585}.relay-health-banner.neutral strong{color:#b4c2d4}
.relay-health-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 12px;margin:0 0 16px}
.relay-health-metrics div{min-width:0}.relay-health-metrics dt,.relay-runtime-kv dt{color:var(--muted);font-size:12px;font-weight:500}
.relay-health-metrics dd{margin:5px 0 0;font-size:14px;font-weight:700;line-height:1.4;overflow-wrap:anywhere;min-height:20px}
.relay-runtime-kv{margin:0;display:grid;gap:0}.relay-runtime-kv>div{display:grid;grid-template-columns:100px minmax(0,1fr);gap:10px;padding:10px 0;border-top:1px solid var(--line)}
.relay-runtime-kv dd{margin:0;font-size:12px;line-height:1.5;overflow-wrap:anywhere}.relay-runtime-kv time{font-variant-numeric:tabular-nums}
.relay-status-sync{font-size:11px;color:var(--muted);margin:12px 0;min-height:16px}.relay-status-sync.warn{color:#f5c86b}
.relay-status-details{border-top:1px solid var(--line);padding-top:12px;margin-top:12px;min-width:0}.relay-status-details summary{cursor:pointer;color:var(--muted);font-size:12px;font-weight:600;padding:3px 0}
.relay-status-details .relay-status-pre{border-radius:6px;margin-top:10px;font-size:11px;max-height:280px}
#relayLogsBtn{font-size:12px;border-radius:6px;margin-top:12px}#realityTestBar{margin-bottom:12px}
.relay-history{border-top:1px solid var(--line);padding-top:16px;margin-top:12px}
.relay-history h3{font-size:13px;margin:0 0 14px}.relay-history .relay-health-metrics dd{font-size:20px;font-variant-numeric:tabular-nums}
.relay-history .relay-health-metrics dd.warn{color:#f5c86b}.relay-history .relay-health-metrics dd.good{color:#55dfa0}
.relay-history-note{font-size:11px;line-height:1.5;color:var(--muted);margin:10px 0}.relay-history-note.warn{color:#f5c86b}
.relay-history-events{list-style:none;margin:10px 0 0;padding:0}.relay-history-events li{padding:10px 0;border-top:1px solid var(--line);font-size:12px;line-height:1.5}
.relay-history-events .event-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap}.relay-history-events small{display:block;color:var(--muted);margin-top:4px}
@media(max-width:380px){.relay-runtime-kv>div{grid-template-columns:82px minmax(0,1fr)}}
</style>
<div class="relay-status-grid"><div class="relay-card" id="relayRawConfig"><h2>Exit config</h2><div id="relayConfigCard" class="relay-kv"></div></div>
<div class="relay-card" id="relayRuntimeCard">
  <div class="relay-status-head"><h2 id="relayStatusHeading">Active tunnel status</h2><button type="button" id="relayRefreshBtn" class="ghost compact" title="Refresh tunnel status" aria-label="Refresh tunnel status"><span aria-hidden="true">&#8635;</span></button></div>
  <div id="realityTestBar" class="reality-toolbar hidden"><button type="button" id="realityTest" class="ghost compact">Test TCP egress</button><output id="realityTestResult" aria-live="polite"></output></div>
  <div id="relayHealthCard"></div><p id="relayStatusSync" class="relay-status-sync" role="status"></p>
  <section class="relay-history" aria-label="Connection history"><h3>Last 24 hours</h3><div id="relayHistorySummary"></div><details id="relayHistoryDetails" class="relay-status-details"><summary>Recent incidents</summary><ol id="relayHistoryEvents" class="relay-history-events"></ol></details></section>
  <details id="relayStatusDetails" class="relay-status-details"><summary>Technical details</summary><pre id="relayStatusRaw" class="relay-status-pre"></pre></details>
  <button type="button" id="relayLogsBtn" class="ghost compact">AmneziaWG logs</button>
  <details id="relayLogsDetails" class="relay-status-details" hidden><summary>Runtime logs</summary><pre id="relayRuntimeLogs" class="relay-status-pre"></pre></details>
</div></div></section>`;
}

function settingsPanel() {
  const toggle = (id, label) => `<label class="settings-switchrow" for="${id}"><span>${label}</span><input type="checkbox" role="switch" id="${id}" name="${id}"></label>`;
  return `<section id="settingsTab" class="settings settings-workspace hidden">
<style>
.app-shell.settings-active .content{max-width:1320px}
#settingsTab.settings-workspace{padding:0;border:0;background:none;box-shadow:none;border-radius:0}
#settingsTab .settings-head{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:12px 0 16px;border-bottom:1px solid #2a3341;position:sticky;top:0;z-index:8;background:#0b1220}
#settingsTab .settings-head h1{font-size:24px;line-height:1.2;margin:0;font-weight:700}
#settingsTab .settings-context{display:block;margin-top:5px;color:#a9b3c2;font-size:12px;overflow-wrap:anywhere}
#settingsTab .settings-savebar{display:flex;gap:12px;align-items:center;flex:0 0 auto}
#settingsTab .settings-save-state{font-size:12px;color:#a4b2c2;min-width:48px;text-align:right}
#settingsTab .settings-save-state.warn{color:#f5c86b}
#settingsTab button.primary,#settingsTab button.ghost{border-radius:6px;box-shadow:none;font-size:13px;padding:8px 12px;font-weight:600;transform:none;min-height:34px}
#settingsTab button.primary{background:#2874e8}#settingsTab button.ghost{background:#293442}
#settingsTab .settings-config{margin:0}
#settingsTab .settings-config-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:30px;border:0;padding:0;margin:0;min-width:0}
#settingsTab .settings-section{min-width:0;padding:18px 0;border-bottom:1px solid #29323e;background:none;border-radius:0;box-shadow:none}
#settingsTab .settings-section.wide{grid-column:1/-1}
#settingsTab .settings-section-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px;min-height:22px}
#settingsTab h2{font-size:14px;font-weight:650;line-height:1.4;margin:0;color:#edf1f6}
#settingsTab .settings-section-meta{color:#a9b3c2;font-size:11px;text-align:right;overflow-wrap:anywhere}
#settingsTab .settings-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
#settingsTab .settings-field{display:grid;gap:6px;min-width:0;color:#aab7c7;font-size:12px;font-weight:500;margin:0}
#settingsTab input:not([type=checkbox]):not([type=file]),#settingsTab textarea,#settingsTab select{width:100%;min-width:0;border:1px solid #344052;background:#101923;color:#ecf1f7;border-radius:6px;padding:8px 10px;font:inherit;font-size:13px;font-weight:450;line-height:1.3;min-height:34px;box-shadow:none}
#settingsTab input:focus-visible,#settingsTab textarea:focus-visible,#settingsTab select:focus-visible,#settingsTab button:focus-visible,#settingsTab summary:focus-visible{outline:2px solid #65b9ff;outline-offset:2px}
#settingsTab textarea{height:84px;min-height:64px;max-height:240px;resize:vertical;font-family:ui-monospace,Consolas,monospace;line-height:1.5}
#settingsTab textarea:disabled{opacity:.55}
#settingsTab .settings-field.hidden{display:none}
#settingsTab .settings-switchrow{display:flex;align-items:center;justify-content:flex-start;gap:10px;margin:0;padding:5px 0;min-height:28px;color:#d6dee9;font-size:12px;font-weight:500;border:0;border-radius:0;background:none;cursor:pointer}
#settingsTab .settings-switchrow input{appearance:none;-webkit-appearance:none;flex:0 0 34px;width:34px;height:20px;min-height:0;padding:0;box-shadow:none;border:1px solid #526071;border-radius:20px;background:#344150;position:relative;margin:0;cursor:pointer}
#settingsTab .settings-switchrow input:before{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:transform .12s ease}
#settingsTab .settings-switchrow input:checked{background:#23845d;border-color:#36a576}#settingsTab .settings-switchrow input:checked:before{transform:translateX(14px)}
#settingsTab .settings-policy{display:flex;flex-wrap:wrap;gap:8px 28px;margin-top:10px}
#settingsTab .settings-policy-title{font-size:11px;color:#93a4b8;margin-top:10px}
#settingsTab .settings-backup-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px}
#settingsTab .settings-backup-head{justify-content:flex-start;flex-wrap:wrap}
#settingsTab .settings-schedule{display:flex;align-items:center;flex-wrap:wrap;gap:8px 16px;margin-left:auto;min-width:0}
#settingsTab .settings-schedule-time{display:flex;align-items:center;gap:8px;font-size:12px;color:#aab7c7;margin:0;font-weight:500;white-space:nowrap}
#settingsTab #AUTO_BACKUP_TIMES{width:142px;flex:0 0 142px;min-height:30px;padding:5px 8px}
#settingsTab .settings-backup-column{display:grid;align-content:start;gap:10px;min-width:0}
#settingsTab .settings-backup-actions{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:12px 0 18px;border-bottom:1px solid #29323e;flex-wrap:wrap}
#settingsTab #restoreForm{display:flex;gap:8px;align-items:center;min-width:0;max-width:100%}
#settingsTab #restoreFile{font-size:12px;min-width:0;width:235px;max-width:100%;color:#aab7c7}
#settingsTab #restoreFile::file-selector-button{border:1px solid #3b485a;background:#1d2937;color:#dce5f0;border-radius:5px;padding:7px 10px;margin-right:8px;font:inherit;cursor:pointer}
#settingsTab #blockedAudit{margin:0;padding:18px 0;border-top:0}
#settingsTab #blockedAudit .audit-head{margin-bottom:10px}
#settingsTab #blockedAudit .audit-head h2{font-size:14px}
#settingsTab #blockedAudit summary{display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none;min-height:30px}
#settingsTab #blockedAudit summary::-webkit-details-marker{display:none}
#settingsTab #blockedAudit summary:before{content:'>';font-size:14px;color:#a9b3c2;transition:transform .12s}
#settingsTab #blockedAudit details[open]>summary:before{transform:rotate(90deg)}
#settingsTab #blockedAudit details[open]>summary{margin-bottom:10px}
#settingsTab #blockedAuditFilter{flex:1;max-width:360px;margin:0 12px 0 auto}
#settingsTab #blockedAuditRefresh{order:3;min-height:32px;width:32px;height:32px;padding:0;font-size:21px}
#settingsTab #blockedAuditState{margin:8px 0;font-size:11px;min-height:14px}
#settingsTab #blockedAudit th,#settingsTab #blockedAudit td{padding:9px 8px;font-size:12px;font-weight:400}
#settingsTab #blockedAudit th{font-size:11px;font-weight:500;background:#111a26;position:sticky;top:0;z-index:1}
#settingsTab .audit-table-scroll{max-height:320px;overflow:auto;min-width:0}
#settingsTab #blockedAudit .audit-note{margin:9px 0 0;float:left}
#settingsTab #blockedAudit .audit-nav{margin-top:8px}
#settingsTab .settings-tokens{clear:both;border-top:1px solid #29323e;padding:16px 0}
#settingsTab .settings-tokens>summary{font-size:14px;font-weight:650;cursor:pointer;color:#edf1f6;padding:3px 0}
#settingsTab .settings-tokens>summary{display:flex;align-items:center;gap:8px;list-style:none;min-height:30px}
#settingsTab .settings-tokens>summary::-webkit-details-marker{display:none}
#settingsTab .settings-tokens>summary:before{content:'>';font-size:14px;color:#a9b3c2;transition:transform .12s}
#settingsTab .settings-tokens[open]>summary:before{transform:rotate(90deg)}
#settingsTab #settingsTokenCount{font-weight:450;font-size:12px;color:#9cacbf;margin-left:8px}
#settingsTab .api-token-form{margin:14px 0;display:flex;gap:8px}
#settingsTab #apiTokenName{flex:1;max-width:360px}
#settingsTab .api-token-row{background:none;border:0;border-bottom:1px solid #29323e;border-radius:0;padding:10px 0;box-shadow:none}
#settingsTab .api-token-name{font-size:13px;font-weight:600}#settingsTab .api-token-meta{font-size:11px;font-weight:400}
#settingsTab #restoreFile{border:0;border-radius:0;padding:0;background:none}
@media(max-width:1000px){#settingsTab .settings-config-grid{grid-template-columns:minmax(0,1fr)}}
@media(max-width:760px){#settingsTab .settings-backup-grid{grid-template-columns:minmax(0,1fr);gap:14px}#settingsTab .settings-save-state{min-width:0;max-width:86px;font-size:11px}#settingsTab .settings-savebar{gap:8px}#settingsTab .settings-backup-actions{align-items:flex-start}#settingsTab #restoreForm{width:100%}#settingsTab #restoreFile{flex:1;width:0}#settingsTab .settings-head{padding-left:50px;min-height:58px}#settingsTab .settings-context{display:none}}
@media(max-width:600px){#settingsTab #blockedAudit .audit-head{flex-wrap:wrap}#settingsTab #blockedAuditFilter{order:4;flex-basis:100%;max-width:none;margin:0}#settingsTab #blockedAuditRefresh{margin-left:auto}#settingsTab #blockedAudit .audit-note{float:none}#settingsTab .settings-head h1{font-size:22px}#settingsTab .settings-head{gap:8px}#settingsTab .settings-save-state{max-width:68px}}
@media(prefers-reduced-motion:reduce){#settingsTab .settings-switchrow input:before{transition:none}}
@media(max-width:600px){#settingsTab .settings-head{display:grid;grid-template-columns:minmax(0,1fr) auto;padding-left:0;gap:6px 12px}#settingsTab .settings-savebar{display:contents}#settingsTab .settings-save-state{grid-column:1/-1;grid-row:2;max-width:none;text-align:right}#settingsTab #settingsSaveBtn{grid-column:2;grid-row:1}}
</style>
<header class="settings-head"><div><h1>Settings</h1><span id="settingsContext" class="settings-context"></span></div><div class="settings-savebar"><output id="settingsSaveState" class="settings-save-state" aria-live="polite">Saved</output><button id="settingsSaveBtn" class="primary" form="settingsForm" type="submit">Save settings</button></div></header>
<form id="settingsForm" class="settings-config"><fieldset id="settingsFields" class="settings-config-grid">
  <section class="settings-section"><div class="settings-section-head"><h2>Node</h2></div><div class="settings-fields">
    <label class="settings-field">Server name<input name="SERVER_NAME" id="SERVER_NAME" placeholder="wg-server-01"></label>
    <label class="settings-field">Server IP<input name="SERVER_PUBLIC_IP" id="SERVER_PUBLIC_IP"></label>
    <label class="settings-field">Portal URL<input name="PORTAL_URL" id="PORTAL_URL" placeholder="https://portal.example.com"></label>
    <label class="settings-field">Relay client subnet<input name="RELAY_CLIENT_SUBNET" id="RELAY_CLIENT_SUBNET" placeholder="10.8.0.0/24"></label>
  </div></section>
  <section class="settings-section"><div class="settings-section-head"><h2>Access</h2><span id="settingsBlockCount" class="settings-section-meta"></span></div>
    ${toggle("BLOCKED_DEST_ENABLED", "Block destination IPs")}
    <label class="settings-field">Blocked IPs / CIDRs<textarea name="BLOCKED_DEST_IPS" id="BLOCKED_DEST_IPS" placeholder="203.0.113.10&#10;198.51.100.0/24" rows="3"></textarea></label>
    <div class="settings-policy-title">Expired clients</div><div class="settings-policy">${toggle("BLOCK_DNS", "Block DNS :53")}${toggle("BLOCK_DOT", "Block DoT :853")}</div>
  </section>
  <section class="settings-section wide"><div class="settings-section-head settings-backup-head"><h2>Backup</h2><span id="settingsBackupSummary" class="settings-section-meta"></span><div class="settings-schedule" id="autoBackupCard">${toggle("AUTO_BACKUP_ENABLED", "Automatic backup")}<label class="settings-schedule-time">Run at (HH:MM)<input name="AUTO_BACKUP_TIMES" id="AUTO_BACKUP_TIMES" placeholder="02:00,14:00"></label></div></div><div class="settings-backup-grid">
    <div class="settings-backup-column"><label class="settings-field">Delivery<select id="BACKUP_DELIVERY" name="BACKUP_DELIVERY"><option value="direct">Direct to Telegram</option><option value="portal">Via portal server</option></select></label>${toggle("TELEGRAM_BACKUP_ENABLED", "Telegram delivery")}</div>
    <div class="settings-backup-column"><label class="settings-field">Portal node API token<input type="password" autocomplete="new-password" id="BACKUP_PORTAL_TOKEN" name="BACKUP_PORTAL_TOKEN"></label><label class="settings-field">Telegram bot token<input type="password" autocomplete="off" name="TELEGRAM_BOT_TOKEN" id="TELEGRAM_BOT_TOKEN"></label><label class="settings-field">Telegram chat ID<input name="TELEGRAM_CHAT_ID" id="TELEGRAM_CHAT_ID"></label></div>
  </div></section>
</fieldset></form>
<div class="settings-backup-actions"><button id="backupBtn" class="ghost" type="button">Backup now</button><form id="restoreForm" enctype="multipart/form-data"><input type="file" id="restoreFile" name="backup" accept=".tar.gz,.tgz,application/gzip" aria-label="Backup archive"><button type="submit" class="ghost">Restore upload</button></form></div>
<div id="settingsAuditSlot"></div>
<details class="settings-tokens" id="settingsTokens"><summary>API tokens <span id="settingsTokenCount">0</span></summary><form id="apiTokenForm" class="api-token-form"><input id="apiTokenName" name="name" placeholder="Token name" aria-label="Token name"><button type="submit" class="primary">Add token</button></form><div id="apiTokenList" class="api-token-list"></div></details>
</section>`;
}

function appPage() {
  return page("WireGuard Admin", `<div class="app-shell"><button id="sidebarOpen" class="hamburger sidebar-open" type="button" aria-label="Open sidebar"><span></span><span></span><span></span></button><div id="sidebarBackdrop" class="sidebar-backdrop"></div><aside class="sidebar"><div class="sidebar-brand"><button id="sidebarToggle" class="hamburger" type="button" aria-label="Toggle sidebar"><span></span><span></span><span></span></button><strong>WireGuard Admin</strong></div><div class="side-group"><span>MANAGEMENT</span><button class="tab active" data-tab="clients">Captive</button><button class="tab" data-tab="relay">Relay</button><button class="tab" data-tab="settings">Settings</button></div><form class="logout-form" method="post" action="/logout"><button type="submit">Logout</button></form></aside><div class="main-shell"><main class="content"><section id="clientsTab"><div class="section-head"><div><h1>Captive</h1><p>Quan ly trang thai captive cua tung WireGuard client.</p></div><div class="section-actions"><button type="button" id="clientSyncBtn" class="ghost compact">Dong bo client</button><button type="button" id="expiryCheckBtn" class="ghost compact">Check het han</button><div class="client-filters" id="clientFilters"><button type="button" class="filter-pill active" data-filter="all">Total <span id="countAll">0</span></button><button type="button" class="filter-pill" data-filter="active">Active <span id="countActive">0</span></button><button type="button" class="filter-pill" data-filter="expired">Expired <span id="countExpired">0</span></button><button type="button" class="filter-pill" data-filter="disabled">Disabled <span id="countDisabled">0</span></button><button type="button" class="filter-pill" data-filter="missing">Da xoa <span id="countMissing">0</span></button></div></div></div><div id="clientList" class="client-list"></div></section>${relayPanel()}${settingsPanel()}</main><footer class="footer">Powered by &#272;&#7841;i An VPN</footer></div></div><div id="toast"></div><script>${clientJs()}</script>`);
}

function css() { return `:root{--bg:#0b1220;--panel:#101827;--panel3:#0e1728;--line:#1e2a3d;--text:#f8fafc;--muted:#93a4bc;--blue:#2f6df6;--blue2:#1d4ed8;--green:#20c76a;--red2:#b91c1c;--shadow:0 18px 42px rgba(0,0,0,.28),0 1px 0 rgba(255,255,255,.04) inset;--shadow2:0 28px 70px rgba(0,0,0,.38),0 10px 24px rgba(2,8,23,.24);--edge:rgba(148,163,184,.14)}*{box-sizing:border-box}html,body{min-height:100%;margin:0;background:#0b1220;color:var(--text);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.app-shell{min-height:100vh;display:flex;align-items:flex-start;background:linear-gradient(180deg,#111827 0,#0b1220 230px),linear-gradient(135deg,rgba(47,109,246,.08),transparent 45%)}.sidebar{position:sticky;top:14px;width:260px;flex:0 0 260px;min-height:calc(100vh - 28px);max-height:calc(100vh - 28px);display:flex;flex-direction:column;margin:14px 0 14px 14px;border:1px solid var(--edge);border-radius:16px;background:linear-gradient(180deg,#102333,#101827 58%,#0b1220);box-shadow:0 24px 70px rgba(0,0,0,.42),0 1px 0 rgba(255,255,255,.05) inset;padding:18px;transition:transform .3s cubic-bezier(.22,1,.36,1),margin-right .3s cubic-bezier(.22,1,.36,1),opacity .2s ease;will-change:transform,margin-right}.sidebar-brand{display:flex;align-items:center;gap:14px;padding:4px 2px 18px;border-bottom:1px solid #1e3449;transition:justify-content .28s ease,border-color .22s ease,padding .28s cubic-bezier(.22,1,.36,1)}.sidebar-brand strong{font-size:18px;line-height:1;color:#fff;font-weight:900;white-space:nowrap;max-width:174px;overflow:hidden;opacity:1;transform:translateX(0);transition:max-width .24s cubic-bezier(.22,1,.36,1),opacity .16s ease,transform .22s ease}.hamburger{width:36px;display:grid;gap:5px;border:0;background:transparent;padding:7px 3px;cursor:pointer;transition:transform .16s ease}.hamburger:hover{transform:translateY(-1px)}.hamburger span{height:2px;background:#e5edf7;border-radius:999px}.hamburger:hover span{background:#33d1ff}.sidebar-open{position:fixed;left:16px;top:16px;z-index:30;width:48px;height:48px;border:1px solid var(--edge);border-radius:14px;background:linear-gradient(180deg,#102333,#101827);box-shadow:0 18px 42px rgba(0,0,0,.32),0 1px 0 rgba(255,255,255,.06) inset;padding:12px;opacity:0;visibility:hidden;pointer-events:none;transform:translateX(-12px);transition:opacity .18s ease,transform .22s ease,visibility .18s ease}.sidebar-backdrop{display:none}.app-shell.sidebar-collapsed .sidebar{transform:translateX(calc(-100% - 28px));margin-right:-274px;pointer-events:none;opacity:.98}.app-shell.sidebar-collapsed .sidebar-open{opacity:1;visibility:visible;pointer-events:auto;transform:translateX(0)}.side-group{display:grid;gap:8px;padding-top:22px;opacity:1;transform:translateX(0);transition:opacity .18s ease,transform .24s ease,visibility .18s ease}.side-group>span{color:#92a1b4;font-size:12px;font-weight:900;letter-spacing:2px;margin:0 0 6px 2px}.side-group>span:before{content:"";display:inline-block;width:4px;height:14px;border-radius:999px;background:#33d1ff;margin-right:12px;vertical-align:-2px}.side-group button{width:100%;border:1px solid transparent;background:transparent;color:#cbd5e1;text-align:left;border-radius:10px;padding:12px 14px;font-size:16px;font-weight:750;cursor:pointer;transition:transform .16s ease,background .16s ease,border-color .16s ease,box-shadow .16s ease}.side-group button:hover{background:#132236;color:#fff;border-color:rgba(34,211,238,.16);box-shadow:0 10px 24px rgba(0,0,0,.18);transform:translateY(-1px)}.side-group .tab.active{background:linear-gradient(135deg,rgba(34,211,238,.16),rgba(47,109,246,.1));box-shadow:inset 3px 0 0 #22d3ee,0 14px 28px rgba(8,47,73,.22);color:#e0faff;border-color:rgba(34,211,238,.22)}.logout-form{margin-top:auto;padding-top:18px;opacity:1;transform:translateX(0);transition:opacity .18s ease,transform .24s ease,visibility .18s ease;display:flex;justify-content:flex-start}.logout-form button{width:auto;min-width:92px;border:1px solid #26384d;background:linear-gradient(180deg,#152238,#0f1726);color:#cbd5e1;border-radius:10px;padding:9px 13px;font-size:14px;font-weight:800;text-align:center;cursor:pointer;box-shadow:0 12px 26px rgba(0,0,0,.18);transition:transform .16s ease,box-shadow .16s ease,background .16s ease,border-color .16s ease}.logout-form button:hover{background:linear-gradient(180deg,#351b26,#24111a);border-color:#7f1d1d;color:#fecaca;box-shadow:0 18px 34px rgba(127,29,29,.18);transform:translateY(-1px)}.main-shell{min-width:0;min-height:100vh;flex:1;display:flex;flex-direction:column}.primary,.ghost{border:0;border-radius:12px;padding:11px 16px;color:white;font-weight:800;font-size:14px;cursor:pointer;white-space:nowrap;transition:transform .16s ease,box-shadow .16s ease,background .16s ease}.primary{background:linear-gradient(180deg,#3b7bff,var(--blue));box-shadow:0 16px 32px rgba(47,109,246,.28),0 1px 0 rgba(255,255,255,.2) inset}.primary:hover{background:linear-gradient(180deg,#2f6df6,var(--blue2));box-shadow:0 22px 42px rgba(47,109,246,.34);transform:translateY(-1px)}.ghost{background:linear-gradient(180deg,#46546a,#323d50);color:#fff;box-shadow:0 12px 26px rgba(0,0,0,.2),0 1px 0 rgba(255,255,255,.08) inset}.ghost:hover{background:linear-gradient(180deg,#53627a,#3b465c);box-shadow:0 18px 34px rgba(0,0,0,.28);transform:translateY(-1px)}.ghost.danger{background:linear-gradient(180deg,#7f1d1d,#5f1717)}.ghost.danger:hover{background:linear-gradient(180deg,#991b1b,#7f1d1d)}.content{width:100%;max-width:1080px;margin:0 auto;padding:22px 20px 26px;flex:1}.section-head{display:flex;align-items:end;justify-content:space-between;gap:16px;margin:0 0 14px}.section-actions{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap}.compact{padding:8px 12px;font-size:13px;border-radius:10px}.client-filters{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}.filter-pill{border:1px solid var(--edge);background:linear-gradient(180deg,#122038,#0d1626);color:#dbeafe;border-radius:999px;padding:8px 11px;font-weight:850;font-size:13px;cursor:pointer;box-shadow:0 12px 28px rgba(0,0,0,.18),0 1px 0 rgba(255,255,255,.06) inset;transition:transform .16s ease,box-shadow .16s ease,border-color .16s ease,background .16s ease}.filter-pill span{margin-left:5px;color:#fff}.filter-pill:hover{transform:translateY(-1px);border-color:rgba(59,130,246,.34);box-shadow:0 16px 32px rgba(0,0,0,.24)}.filter-pill.active{background:linear-gradient(180deg,#3b7bff,var(--blue));border-color:rgba(96,165,250,.48);color:#fff;box-shadow:0 16px 32px rgba(47,109,246,.25),0 1px 0 rgba(255,255,255,.18) inset}.section-head h1{margin:0;font-size:26px;letter-spacing:0}.relay-title-line{display:flex;align-items:center;gap:14px}.relay-master-switch{justify-self:start}.section-head p{margin:5px 0 0;color:var(--muted);font-size:14px}.summary-pill{border:1px solid var(--edge);background:linear-gradient(180deg,#122038,#0d1626);color:#dbeafe;border-radius:999px;padding:8px 12px;font-weight:800;font-size:14px;box-shadow:0 12px 28px rgba(0,0,0,.22),0 1px 0 rgba(255,255,255,.06) inset}.client-list{display:grid;gap:8px}.client-row{min-height:72px;background:linear-gradient(180deg,#121d30,#0f1828);border:1px solid var(--edge);border-radius:12px;box-shadow:0 8px 18px rgba(0,0,0,.18),0 1px 0 rgba(255,255,255,.035) inset;display:grid;grid-template-columns:minmax(180px,1fr) 150px 86px 64px;align-items:center;gap:14px;padding:13px 16px;position:relative;overflow:hidden}.client-row>*{position:relative;z-index:1}.client-row:before{content:"";position:absolute;inset:0;z-index:0;pointer-events:none;opacity:0;background:linear-gradient(180deg,rgba(35,55,86,.45),rgba(18,29,48,.16));transition:opacity .14s ease}.client-row:hover:before{opacity:1}body.is-scrolling .client-row:before{opacity:0;transition:none}.name{font-size:19px;font-weight:900;line-height:1.05}.name-line{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:5px}.expiry-badge{border:1px solid rgba(148,163,184,.16);border-radius:999px;padding:4px 8px;font-size:11px;font-weight:850;color:#dbeafe;background:rgba(15,23,42,.5)}.expiry-badge.good{color:#86efac;border-color:rgba(34,197,94,.22);background:rgba(20,83,45,.24)}.expiry-badge.bad{color:#fecaca;border-color:rgba(239,68,68,.22);background:rgba(127,29,29,.24)}.expiry-badge.none{color:#93a4bc}.renew-open{justify-self:end;padding:9px 12px;font-size:12px}.renew-panel{grid-column:1/-1;border:1px solid rgba(38,52,73,.8);background:rgba(8,17,31,.65);border-radius:10px;padding:12px;display:grid;gap:12px;box-shadow:inset 0 1px 0 rgba(255,255,255,.04)}.renew-quick{display:flex;gap:8px;flex-wrap:wrap}.renew-quick .ghost{padding:9px 11px;font-size:12px}.renew-manual{display:flex;align-items:end;gap:10px;flex-wrap:wrap}.renew-manual label{display:grid;gap:6px;color:#c7d2e2;font-size:12px;font-weight:800}.date-display{border:1px solid #263449;background:linear-gradient(180deg,#0c1627,#08111f);color:#eaf2ff;border-radius:10px;padding:10px 12px;min-width:190px;font:inherit;font-weight:900;text-align:left;cursor:pointer;box-shadow:inset 0 2px 8px rgba(0,0,0,.24);transition:border-color .16s ease,box-shadow .16s ease,transform .16s ease}.date-display:hover{border-color:rgba(34,211,238,.42);box-shadow:inset 0 2px 8px rgba(0,0,0,.24),0 12px 24px rgba(8,47,73,.18);transform:translateY(-1px)}.date-popover{position:fixed;z-index:50;width:min(360px,calc(100vw - 24px));border:1px solid rgba(38,52,73,.9);background:linear-gradient(180deg,#111923,#0a121d);border-radius:13px;padding:12px;box-shadow:0 28px 70px rgba(0,0,0,.46),0 1px 0 rgba(255,255,255,.06) inset}.picker-head{display:grid;grid-template-columns:1fr 88px 34px;align-items:center;gap:8px;margin-bottom:10px}.picker-head select,.picker-head input{min-width:0;border:1px solid #263449;background:#101923;color:#eaf2ff;border-radius:9px;padding:8px 9px;font:inherit;font-size:12px;font-weight:900}.picker-close,.date-day{border:0;border-radius:9px;background:transparent;color:#cbd5e1;font-weight:850;cursor:pointer}.picker-close{height:34px;background:#263244;font-size:18px;line-height:1}.picker-close:hover,.date-day:hover{background:#1f2c3e;color:#fff}.picker-week,.picker-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:5px;text-align:center}.picker-week span{color:#7d8ba1;font-size:11px;font-weight:900}.date-day{height:31px;font-size:12px}.date-day.active{background:#0ea5b7;color:#ecfeff;box-shadow:0 10px 20px rgba(14,165,183,.22)}.time-row{margin-top:10px;display:grid;gap:6px;color:#c7d2e2;font-size:12px;font-weight:800}.time-row input{border:1px solid #263449;background:#101923;color:#eaf2ff;border-radius:10px;padding:9px 11px;font:inherit;font-weight:900;min-width:140px}.renew-manual .primary{padding:10px 13px;font-size:12px}.sub{display:flex;gap:12px;align-items:center;color:#9bc9ff;font-size:15px}.ip{color:#9bc9ff}.status{color:var(--muted);font-size:12px}.status strong{display:block;color:var(--text);font-size:15px;font-weight:850;margin-bottom:3px}.status.active strong{color:var(--green)}.status.disabled strong{color:#fbbf24}.status.expired strong{color:#ff6b6b}.status.missing strong{color:#fbbf24}.source-missing-note{justify-self:end;color:#fbbf24;font-size:12px;font-weight:850}.client-delete{justify-self:end;width:40px;height:38px;border:1px solid rgba(239,68,68,.28);border-radius:10px;background:linear-gradient(180deg,#7f1d1d,#5f1717);color:#fff;font-size:19px;line-height:1;cursor:pointer;box-shadow:0 10px 22px rgba(127,29,29,.2)}.client-delete:hover{background:linear-gradient(180deg,#991b1b,#7f1d1d);transform:translateY(-1px)}.source-missing-row{border-color:rgba(251,191,36,.26)}.avatar-wrap,.avatar,.dot{display:none}.switch{--switch-w:58px;--switch-h:31px;--knob:23px;--gap:4px;justify-self:end;position:relative;display:inline-block;width:var(--switch-w);height:var(--switch-h);line-height:0;vertical-align:middle}.switch input{display:none}.slider{position:absolute;inset:0;border-radius:999px;background:#334155;transition:background .18s ease;box-shadow:inset 0 0 0 1px rgba(255,255,255,.08),0 10px 20px rgba(0,0,0,.22)}.slider:before{content:"";position:absolute;width:var(--knob);height:var(--knob);left:var(--gap);top:0;bottom:0;margin:auto 0;background:white;border-radius:50%;transform:translateX(calc(var(--switch-w) - var(--knob) - (var(--gap) * 2)));transition:transform .18s ease,box-shadow .18s ease;box-shadow:0 4px 14px rgba(0,0,0,.34)}.switch input:checked+.slider{background:var(--green)}.switch input:not(:checked)+.slider{background:var(--red2)}.switch input:not(:checked)+.slider:before{transform:translateX(0)}.switch.is-pending{pointer-events:none}.switch input:disabled+.slider{opacity:.55;cursor:wait}.empty{padding:30px 20px;background:linear-gradient(180deg,#121d30,#0f1828);border:1px solid var(--edge);border-radius:12px;color:var(--muted);text-align:center;box-shadow:var(--shadow)}.hidden{display:none}.settings{background:linear-gradient(180deg,#111c2f,#0d1728);border:1px solid var(--edge);border-radius:14px;box-shadow:var(--shadow2);padding:20px}.settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.settings label.hidden{display:none}.settings label{display:grid;gap:7px;color:#c7d2e2;font-size:12px;font-weight:800}.settings input,.settings textarea,.settings select{border:1px solid #263449;background:linear-gradient(180deg,#0c1627,#08111f);color:var(--text);border-radius:10px;padding:11px 12px;font:inherit;min-width:0;box-shadow:inset 0 2px 8px rgba(0,0,0,.24);transition:border-color .16s ease,box-shadow .16s ease,transform .16s ease}.settings textarea{min-height:108px;resize:vertical;line-height:1.45}.settings input:focus,.settings textarea:focus,.settings select:focus{outline:2px solid rgba(47,109,246,.45);border-color:#3b82f6;box-shadow:inset 0 2px 8px rgba(0,0,0,.24),0 0 0 4px rgba(47,109,246,.12)}.settings-check-grid{grid-column:1/-1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.settings .check{display:flex;align-items:center;gap:8px;background:linear-gradient(180deg,#0d1829,#091221);border:1px solid #263449;border-radius:10px;padding:9px 10px;min-height:46px;box-shadow:0 10px 22px rgba(0,0,0,.14);transition:transform .16s ease,border-color .16s ease,box-shadow .16s ease}.settings .check:hover{transform:translateY(-1px);border-color:rgba(59,130,246,.32);box-shadow:0 16px 30px rgba(0,0,0,.22)}.settings .check input{width:14px;height:14px;flex:0 0 14px}.settings .check span{font-size:12px;line-height:1.2}.check-line{display:flex;align-items:center;gap:8px}.auto-backup-card{display:grid!important;align-items:stretch!important;gap:10px}.auto-backup-times{display:none!important}.auto-backup-card.is-enabled .auto-backup-times{display:grid!important}.auto-backup-card .auto-backup-times input{width:100%;margin-top:0}.wide{grid-column:1/-1}.save-btn{justify-self:start;margin-top:2px}.backup-panel{display:flex;align-items:center;gap:10px;margin-top:16px;flex-wrap:wrap}.backup-panel form{display:flex;gap:9px;align-items:center;flex-wrap:wrap}.backup-panel input[type=file]{color:var(--muted);max-width:100%}.api-token-card{margin-top:16px;border:1px solid #263449;border-radius:12px;background:linear-gradient(180deg,#0d1829,#091221);padding:14px;box-shadow:0 14px 30px rgba(0,0,0,.2),0 1px 0 rgba(255,255,255,.04) inset}.api-token-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:12px}.api-token-head h2{margin:0;color:#eaf2ff;font-size:16px;line-height:1}.api-token-head p{margin:6px 0 0;color:var(--muted);font-size:12px}.api-token-form{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px}.api-token-form input{flex:1 1 220px}.api-token-list{display:grid;gap:8px}.api-token-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:10px;border:1px solid rgba(38,52,73,.75);border-radius:10px;background:rgba(6,16,31,.5);padding:10px}.api-token-name{font-weight:850;color:#e5edf7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.api-token-meta{display:block;margin-top:3px;color:#93a4bc;font-size:12px;font-weight:700}.api-token-empty{color:var(--muted);font-size:13px;padding:8px 0}.relay-switch{flex:0 0 58px}.relay-ops{display:grid;gap:10px;margin-top:16px}.relay-op-row{display:flex;align-items:center;justify-content:space-between;gap:16px;border:1px solid #263449;background:linear-gradient(180deg,#0d1829,#091221);border-radius:12px;padding:12px 14px;box-shadow:0 10px 22px rgba(0,0,0,.14)}.relay-op-row strong{display:block;font-size:15px}.relay-op-row span{display:block;color:var(--muted);font-size:12px;margin-top:3px}.relay-op-actions{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:176px;margin-left:auto}.relay-op-row>.relay-switch{margin-left:auto}.relay-status-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:14px}.relay-card{background:linear-gradient(180deg,#0d1829,#091221);border:1px solid #263449;border-radius:12px;padding:13px 14px;box-shadow:0 14px 30px rgba(0,0,0,.2),0 1px 0 rgba(255,255,255,.04) inset}.relay-card h2{margin:0 0 10px;font-size:14px;line-height:1;color:#eaf2ff}.relay-kv{display:grid;gap:7px}.relay-kv-row{display:grid;grid-template-columns:minmax(120px,.75fr) minmax(0,1fr);gap:10px;align-items:center;border:1px solid rgba(38,52,73,.7);border-radius:9px;background:rgba(6,16,31,.46);padding:8px 10px;min-height:36px}.relay-kv-row span{color:#93a4bc;font-size:12px;font-weight:800;text-transform:capitalize}.relay-kv-row strong{min-width:0;color:#e5edf7;font-size:13px;font-weight:850;overflow-wrap:anywhere}.relay-kv-row strong.good{color:var(--green)}.relay-kv-row strong.bad{color:#ff6b6b}.relay-kv-row strong.warn{color:#fbbf24}.relay-section{margin:6px 0 1px;color:#6fdcff;font-size:11px;font-weight:900;letter-spacing:1.4px;text-transform:uppercase}.relay-empty{color:var(--muted);font-size:13px;padding:8px 0}.relay-conf-pre{margin:0;background:rgba(6,16,31,.58);border:1px solid rgba(38,52,73,.7);border-radius:10px;padding:11px;color:#dbeafe;font-size:12px;line-height:1.45;white-space:pre-wrap;overflow:auto;max-height:320px}.relay-path{color:#93a4bc;font-size:12px;font-weight:800;margin:-2px 0 9px;overflow-wrap:anywhere}.relay-status-pre{margin:0;background:rgba(6,16,31,.58);border:1px solid rgba(38,52,73,.7);border-radius:10px;padding:11px;color:#dbeafe;font-size:12px;line-height:1.45;white-space:pre-wrap;overflow:auto;max-height:320px}.status-token.good{color:var(--green);font-weight:900}.status-token.bad{color:#ff6b6b;font-weight:900}.status-token.warn{color:#fbbf24;font-weight:900}.footer{padding:12px 16px;color:#7890bc;text-align:center;font-size:15px;border-top:1px solid rgba(30,42,61,.45);background:#0b1220}#toast{position:fixed;right:20px;bottom:20px;max-width:340px;padding:12px 14px;border-radius:10px;background:#e5e7eb;color:#0f172a;opacity:0;transform:translateY(10px);transition:.18s ease;font-weight:750;z-index:20}#toast.show{opacity:1;transform:translateY(0)}.login-shell{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:18px;background:linear-gradient(180deg,#111827,#0b1220)}.login-card{width:min(420px,calc(100vw - 28px));background:linear-gradient(180deg,#111c2f,#0d1728);border:1px solid var(--edge);border-radius:16px;padding:28px;box-shadow:var(--shadow2)}.login-card h1{font-size:32px;margin:0 0 18px;line-height:1.05}.login-title{display:flex;align-items:center;gap:12px}.login-logo{width:38px;height:38px;flex:0 0 38px;display:inline-grid}.login-logo svg{width:100%;height:100%;display:block}.login-card p{color:var(--muted);margin:0 0 18px;font-size:15px}.login-card input,.login-card button{width:100%;margin-top:12px}.login-card input{border:1px solid #263449;background:linear-gradient(180deg,#0c1627,#08111f);color:var(--text);border-radius:12px;padding:14px 14px;font:inherit;font-size:16px;line-height:1.2;min-height:50px;box-shadow:inset 0 2px 8px rgba(0,0,0,.24)}.login-card button{border:0;border-radius:12px;background:linear-gradient(180deg,#3b7bff,var(--blue));color:white;padding:14px 14px;min-height:50px;font-size:16px;font-weight:850;cursor:pointer;box-shadow:0 16px 32px rgba(47,109,246,.28),0 1px 0 rgba(255,255,255,.2) inset}.alert{background:#451a1a;color:#fecaca;border-radius:10px;padding:9px 10px;margin-top:12px}@media(hover:none),(pointer:coarse){.client-row,.client-row:hover{border-color:var(--edge)!important;transform:none!important;background:linear-gradient(180deg,#121d30,#0f1828)!important;box-shadow:0 8px 18px rgba(0,0,0,.18),0 1px 0 rgba(255,255,255,.035) inset!important}.client-row,.client-row *{-webkit-tap-highlight-color:transparent}}@media(max-width:820px){.settings-check-grid{grid-template-columns:1fr}.app-shell{display:block}.sidebar{position:fixed;z-index:40;left:10px;top:10px;width:min(320px,calc(100vw - 20px));height:calc(100dvh - 20px);min-height:0;max-height:calc(100dvh - 20px);margin:0;border-radius:16px;padding:16px;overflow:auto;transform:translateX(0);transition:transform .28s cubic-bezier(.22,1,.36,1),opacity .18s ease}.sidebar-backdrop{display:block;position:fixed;inset:0;z-index:35;background:rgba(2,6,23,.56);backdrop-filter:blur(2px);opacity:1;visibility:visible;pointer-events:auto;transition:opacity .2s ease,visibility .2s ease}.sidebar-brand{padding:2px 2px 16px}.sidebar-brand strong{font-size:20px;max-width:none;min-width:0;flex:1}.hamburger{width:36px;flex:0 0 36px}.app-shell.sidebar-collapsed .sidebar{transform:translateX(calc(-100% - 24px));margin-right:0;pointer-events:none;opacity:.98;padding:16px}.app-shell.sidebar-collapsed .sidebar-backdrop{opacity:0;visibility:hidden;pointer-events:none}.app-shell.sidebar-collapsed .sidebar-open{left:12px;top:12px;width:44px;height:44px;padding:10px}.app-shell.sidebar-collapsed .sidebar-brand{justify-content:flex-start}.side-group{padding-top:18px;grid-template-columns:1fr}.side-group>span{grid-column:1/-1}.side-group button{text-align:left;padding:12px 14px;font-size:16px}.content{padding:70px 14px 22px}.section-head{align-items:flex-start;flex-direction:column;margin-bottom:12px}.section-head h1{font-size:25px}.section-head p{font-size:14px}.client-list{gap:10px}.client-row{grid-template-columns:1fr 62px;min-height:74px;padding:14px 15px}.renew-open{grid-column:1;justify-self:start}.source-missing-note{display:none}.client-delete{grid-column:2;grid-row:1}.renew-panel{grid-column:1/-1}.date-display{min-width:0;width:100%}.name{font-size:20px}.sub{font-size:15px}.status{display:none}.switch{--switch-w:62px;--switch-h:33px;--knob:25px;--gap:4px;grid-column:2;grid-row:1;width:var(--switch-w);height:var(--switch-h)}.settings{padding:16px}.settings-grid{grid-template-columns:1fr}.relay-status-grid{grid-template-columns:1fr}.relay-op-row{align-items:flex-start}.relay-op-actions{align-self:flex-end}.api-token-row{grid-template-columns:1fr;align-items:stretch}.api-token-row .ghost{justify-self:start}.settings label.hidden{display:none}.settings label{font-size:13px}.settings input,.settings textarea,.settings select{padding:12px 13px}.primary,.ghost{padding:11px 14px;font-size:15px}.footer{font-size:14px;padding:10px 14px}.login-shell{padding:20px 14px;align-items:center}.login-card{width:min(440px,calc(100vw - 28px));padding:30px 22px;border-radius:18px}.login-card h1{font-size:34px;margin-bottom:20px}.login-logo{width:42px;height:42px;flex-basis:42px}.login-card p{font-size:16px;margin-bottom:20px}.login-card input,.login-card button{margin-top:14px;min-height:54px;font-size:17px;border-radius:14px}.login-card input{padding:15px 15px}.login-card button{padding:15px 15px}}`; }
function clientJs() { return `let state={clients:[],config:{},relay:{}};let activeClientFilter='all';let toggleSeq=0;const pendingToggles={};const $=(id)=>document.getElementById(id);
function initSidebar(){const shell=document.querySelector('.app-shell');const btn=$('sidebarToggle');const openBtn=$('sidebarOpen');const backdrop=$('sidebarBackdrop');if(!shell||!btn)return;const isMobile=()=>window.matchMedia('(max-width:820px)').matches;const setCollapsed=(collapsed)=>{shell.classList.toggle('sidebar-collapsed',collapsed);btn.setAttribute('aria-expanded',String(!collapsed));if(openBtn)openBtn.setAttribute('aria-expanded',String(!collapsed));try{localStorage.setItem('sidebarCollapsed',collapsed?'1':'0')}catch{}};let saved=false;try{saved=localStorage.getItem('sidebarCollapsed')==='1'}catch{}setCollapsed(isMobile()?true:saved);btn.addEventListener('click',()=>setCollapsed(!shell.classList.contains('sidebar-collapsed')));if(openBtn)openBtn.addEventListener('click',()=>setCollapsed(false));if(backdrop)backdrop.addEventListener('click',()=>setCollapsed(true));document.querySelectorAll('.tab').forEach((tab)=>tab.addEventListener('click',()=>{if(isMobile())setCollapsed(true)}))}
function initScrollHoverGuard(){let timer=0;const mark=()=>{document.body.classList.add('is-scrolling');clearTimeout(timer);timer=setTimeout(()=>document.body.classList.remove('is-scrolling'),520)};window.addEventListener('wheel',mark,{passive:true});window.addEventListener('scroll',mark,{passive:true})}
function toast(message){const box=$('toast');box.textContent=message;box.classList.add('show');setTimeout(()=>box.classList.remove('show'),2200)}
const API_BASE='/api/v1';const API_ENDPOINTS={state:API_BASE+'/state',sync:API_BASE+'/sync',clientStatus:(ip)=>API_BASE+'/clients/'+encodeURIComponent(ip)+'/status',clientExpiry:(ip)=>API_BASE+'/clients/'+encodeURIComponent(ip)+'/expiry',clientDelete:(ip)=>API_BASE+'/clients/'+encodeURIComponent(ip),clientSync:API_BASE+'/clients/sync',settings:API_BASE+'/settings',tokens:API_BASE+'/tokens',token:(id)=>API_BASE+'/tokens/'+encodeURIComponent(id),tokenCopy:(id)=>API_BASE+'/tokens/'+encodeURIComponent(id)+'/copy',relayAction:API_BASE+'/relay/action',relayImport:API_BASE+'/relay/import',backup:API_BASE+'/backup',restore:API_BASE+'/restore',expiryCheck:API_BASE+'/expiry/check'};async function api(path,options={}){const res=await fetch(path,{headers:{'Content-Type':'application/json',...(options.headers||{})},...options});const data=await res.json();if(!res.ok||data.ok===false)throw new Error(data.error||'Request failed');return data}
function escapeHtml(v){return String(v).replace(/[&<>"']/g,(ch)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]))}
function mergeClientResult(ip,captive,clients){const fresh=(clients||[]).find((item)=>item.ip===ip);state.clients=state.clients.map((client)=>client.ip===ip?{...client,...fresh,captive}:client)}
function formatExpiry(value){if(!value)return 'Chua co han';const date=new Date(value);if(!Number.isFinite(date.getTime()))return 'Han khong hop le';return 'Het han: '+date.toLocaleString('vi-VN',{hour12:false,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})}
function expiryClass(value){if(!value)return 'none';const date=new Date(value);if(!Number.isFinite(date.getTime()))return 'bad';return date.getTime()<=Date.now()?'bad':'good'}
function pad2(v){return String(v).padStart(2,'0')}
function addClientMonths(date,months){const next=new Date(date.getTime());const day=next.getDate();next.setMonth(next.getMonth()+months,1);const last=new Date(next.getFullYear(),next.getMonth()+1,0).getDate();next.setDate(Math.min(day,last));return next}
function toDateTimeLocal(value){const date=value?new Date(value):new Date();if(!Number.isFinite(date.getTime()))return '';return date.getFullYear()+'-'+pad2(date.getMonth()+1)+'-'+pad2(date.getDate())+'T'+pad2(date.getHours())+':'+pad2(date.getMinutes())}
function formatDateTimeInput(value){const date=value?new Date(value):new Date();if(!Number.isFinite(date.getTime()))return '';return pad2(date.getDate())+'/'+pad2(date.getMonth()+1)+'/'+date.getFullYear()+' '+pad2(date.getHours())+':'+pad2(date.getMinutes())}
function clientCounts(){const counts={all:state.clients.length,active:0,expired:0,disabled:0,missing:0};state.clients.forEach((client)=>{if(client.source_present===false){counts.missing++;return}const status=client.status||'active';if(counts[status]!==undefined)counts[status]++});return counts}
function renderClientFilters(){const counts=clientCounts();const ids={all:'countAll',active:'countActive',expired:'countExpired',disabled:'countDisabled',missing:'countMissing'};Object.entries(ids).forEach(([key,id])=>{const el=$(id);if(el)el.textContent=counts[key]||0});document.querySelectorAll('.filter-pill').forEach((btn)=>btn.classList.toggle('active',btn.dataset.filter===activeClientFilter))}
function visibleClients(){if(activeClientFilter==='all')return state.clients;if(activeClientFilter==='missing')return state.clients.filter((client)=>client.source_present===false);return state.clients.filter((client)=>client.source_present!==false&&(client.status||'active')===activeClientFilter)}
function renderClients(){
  const list=$('clientList');renderClientFilters();const clients=visibleClients();
  if(!state.clients.length){list.innerHTML='<div class="empty">No clients found in wg0.json or wg0.conf.</div>';return}
  if(!clients.length){list.innerHTML='<div class="empty">No clients in this status.</div>';return}
  list.innerHTML=clients.map((c)=>{
    const pending=pendingToggles[c.ip];const status=c.status||'active';const missing=c.source_present===false;const checked=pending?pending.previousChecked:!c.disabled;const expiryText=formatExpiry(c.expires_at);const expClass=expiryClass(c.expires_at);const pickerValue=toDateTimeLocal(c.expires_at);
    const statusTitle=missing?'Da xoa khoi wg0':(status==='active'?'Dang hoat dong':(status==='disabled'?'Disabled':'Expired'));
    const statusSub=missing?'cho xoa database':(pending?'updating':(status==='active'?'internet open':(status==='disabled'?'admin off':'het han')));
    const action=missing?'<span class="source-missing-note">Khong con trong WireGuard</span>':'<button type="button" class="ghost renew-open" data-ip="'+c.ip+'">Gia han</button>';
    const control=missing?'<button type="button" class="client-delete" data-ip="'+c.ip+'" title="Xoa khoi database" aria-label="Xoa '+escapeHtml(c.name)+' khoi database">&#128465;</button>':'<label class="switch '+(pending?'is-pending':'')+'" title="Toggle active/disabled"><input type="checkbox" data-ip="'+c.ip+'" '+(checked?'checked':'')+' '+(pending?'disabled':'')+'><span class="slider"></span></label>';
    const renew=missing?'':'<div class="renew-panel hidden" data-panel-ip="'+c.ip+'"><div class="renew-quick"><button type="button" class="ghost renew-quick-btn" data-ip="'+c.ip+'" data-months="1">+1 thang</button><button type="button" class="ghost renew-quick-btn" data-ip="'+c.ip+'" data-months="3">+3 thang</button><button type="button" class="ghost renew-quick-btn" data-ip="'+c.ip+'" data-months="6">+6 thang</button><button type="button" class="ghost renew-quick-btn" data-ip="'+c.ip+'" data-months="12">+1 nam</button></div><form class="renew-manual" data-ip="'+c.ip+'"><label>Thoi gian het han<button type="button" class="date-display" data-ip="'+c.ip+'">'+escapeHtml(formatDateTimeInput(pickerValue))+'</button><input type="hidden" name="expires_at" value="'+pickerValue+'"></label><button type="submit" class="primary">Luu thoi gian</button></form></div>';
    return '<div class="client-row '+(missing?'source-missing-row':'')+'" data-ip="'+c.ip+'"><div><div class="name-line"><div class="name">'+escapeHtml(c.name)+'</div><span class="expiry-badge '+expClass+'">'+escapeHtml(expiryText)+'</span></div><div class="sub"><span class="ip">'+c.ip+'</span></div></div><div class="status '+(missing?'missing':status)+'"><strong>'+statusTitle+'</strong><span>'+statusSub+'</span></div>'+action+control+renew+'</div>';
  }).join('')
}function pickerDate(ip){const input=document.querySelector('.renew-manual[data-ip="'+ip+'"] input[name="expires_at"]');const date=input?.value?new Date(input.value):new Date();return Number.isFinite(date.getTime())?date:new Date()}
function datePickerEl(){let box=$('datePickerPopover');if(!box){box=document.createElement('div');box.id='datePickerPopover';box.className='date-popover hidden';document.body.appendChild(box)}return box}
function clamp(value,min,max){return Math.max(min,Math.min(max,value))}
let activeDatePickerIp='';
function closeDatePicker(){const box=$('datePickerPopover');if(box)box.classList.add('hidden');activeDatePickerIp=''}
function positionDatePicker(anchor){const box=$('datePickerPopover');if(!box||!anchor)return;const rect=anchor.getBoundingClientRect();const width=box.offsetWidth||360;const height=box.offsetHeight||320;const left=clamp(rect.left,12,Math.max(12,window.innerWidth-width-12));let top=rect.bottom+8;if(top+height>window.innerHeight-12)top=rect.top-height-8;top=clamp(top,12,Math.max(12,window.innerHeight-height-12));box.style.left=left+'px';box.style.top=top+'px'}
function openDatePicker(ip,anchor){activeDatePickerIp=ip;const box=datePickerEl();renderFloatingDatePicker(box,ip);box.classList.remove('hidden');positionDatePicker(anchor)}
function syncOpenPicker(ip){const box=$('datePickerPopover');if(box&&!box.classList.contains('hidden')&&activeDatePickerIp===ip)renderFloatingDatePicker(box,ip)}
function setPickerDate(ip,date){const form=document.querySelector('.renew-manual[data-ip="'+ip+'"]');if(!form)return;form.querySelector('input[name="expires_at"]').value=toDateTimeLocal(date);const display=form.querySelector('.date-display');if(display)display.textContent=formatDateTimeInput(date);syncOpenPicker(ip)}
function renderFloatingDatePicker(box,ip){const selected=pickerDate(ip);const monthOptions=Array.from({length:12},(_,i)=>'<option value="'+i+'" '+(i===selected.getMonth()?'selected':'')+'>Thang '+(i+1)+'</option>').join('');const month=new Date(selected.getFullYear(),selected.getMonth(),1);const start=(month.getDay()+6)%7;const days=new Date(selected.getFullYear(),selected.getMonth()+1,0).getDate();let cells='';for(let i=0;i<start;i++)cells+='<span></span>';for(let d=1;d<=days;d++){const active=d===selected.getDate();cells+='<button type="button" class="date-day '+(active?'active':'')+'" data-day="'+d+'">'+d+'</button>'}box.innerHTML='<div class="picker-head"><select class="picker-month">'+monthOptions+'</select><input class="picker-year" type="number" min="2020" max="2099" value="'+selected.getFullYear()+'"><button type="button" class="picker-close" title="Dong">x</button></div><div class="picker-week"><span>T2</span><span>T3</span><span>T4</span><span>T5</span><span>T6</span><span>T7</span><span>CN</span></div><div class="picker-grid">'+cells+'</div><label class="time-row">Gio het han<input type="time" value="'+pad2(selected.getHours())+':'+pad2(selected.getMinutes())+'"></label>'}function updateAutoBackupCard(){const card=$('autoBackupCard');const input=$('AUTO_BACKUP_ENABLED');if(card&&input)card.classList.toggle('is-enabled',input.checked)}
function renderApiTokens(){const box=$('apiTokenList');if(!box)return;const tokens=state.api_tokens||[];$('settingsTokenCount').textContent=tokens.length;if(!tokens.length){box.innerHTML='<div class="api-token-empty">No API tokens yet.</div>';return}box.innerHTML=tokens.map((item)=>'<div class="api-token-row" data-id="'+escapeHtml(item.id)+'"><div><div class="api-token-name">'+escapeHtml(item.name||'API token')+'</div><span class="api-token-meta">'+escapeHtml(item.prefix||'wgc_')+'... · '+escapeHtml(item.created_at||'')+'</span></div><button type="button" class="ghost compact api-token-copy" data-id="'+escapeHtml(item.id)+'">Copy</button><button type="button" class="ghost danger compact api-token-delete" data-id="'+escapeHtml(item.id)+'">Delete</button></div>').join('')}
async function copyText(value){try{await navigator.clipboard.writeText(value);return true}catch{const input=document.createElement('textarea');input.value=value;document.body.appendChild(input);input.select();const ok=document.execCommand('copy');input.remove();return ok}}
function renderBlockedDestInput(){$('BLOCKED_DEST_IPS').disabled=!$('BLOCKED_DEST_ENABLED').checked}
let auditBusy=false,auditCursor=0,auditNext=null,auditQuery='',auditStack=[];
function initBlockedAudit(){
  const section=document.createElement('section');section.id='blockedAudit';
  section.innerHTML='<style>#blockedAudit{margin-top:24px;border-top:1px solid var(--line);padding-top:20px;min-width:0}#blockedAudit h2{font-size:16px;margin:0}#blockedAudit .audit-head{display:flex;gap:12px;justify-content:space-between;align-items:center}#blockedAuditRefresh{width:34px;height:34px;padding:0;border-radius:6px;font-size:22px}#blockedAuditFilter{display:flex;gap:8px;margin:14px 0}#blockedAuditFilter input{min-width:0;flex:1;border:1px solid var(--line);background:#0b1421;color:var(--text);padding:10px;border-radius:6px;font:inherit}#blockedAudit button{border-radius:6px}#blockedAuditState{font-size:12px;color:var(--muted);min-height:18px}#blockedAudit table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:12px}#blockedAudit th{text-align:left;color:var(--muted);font-weight:500}#blockedAudit td,#blockedAudit th{padding:11px 8px;border-bottom:1px solid var(--line);overflow-wrap:anywhere;vertical-align:top}#blockedAudit td small{display:block;color:var(--muted);margin-top:3px}#blockedAudit .audit-nav{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}#blockedAudit .audit-note{font-size:11px;color:var(--muted)}@media(max-width:600px){#blockedAudit thead{display:none}#blockedAudit tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:8px 0;border-bottom:1px solid var(--line)}#blockedAudit td{display:block;border:0;padding:6px 4px}#blockedAudit td:before{content:attr(data-label);display:block;color:var(--muted);margin-bottom:4px}#blockedAudit td:first-child{grid-column:1/-1}}</style>'+
    '<div class="audit-head"><h2>Blocked access log</h2><button type="button" id="blockedAuditRefresh" class="ghost" title="Refresh blocked access log" aria-label="Refresh blocked access log">&#8635;</button></div>'+
    '<form id="blockedAuditFilter"><input id="blockedAuditQuery" type="search" placeholder="User or IP" aria-label="Filter blocked access by user or IP" maxlength="128"><button class="ghost compact" type="submit">Search</button></form>'+
    '<p id="blockedAuditState" role="status"></p><table><thead><tr><th>Time</th><th>User</th><th>VPN IP</th><th>Blocked IP</th><th>Protocol / port</th></tr></thead><tbody id="blockedAuditRows"></tbody></table>'+
    '<p class="audit-note" title="At most one record per source/destination per minute, with a global logging limit. Repeated packets may be omitted.">Sampled records / 7-day retention</p><div class="audit-nav"><button type="button" id="blockedAuditNewer" class="ghost compact" disabled>Newer</button><button type="button" id="blockedAuditOlder" class="ghost compact" disabled>Older</button></div>';
  const scroller=document.createElement('div');scroller.className='audit-table-scroll';const table=section.querySelector('table');table.before(scroller);scroller.appendChild(table);
  const head=section.querySelector('.audit-head');head.insertBefore(section.querySelector('#blockedAuditFilter'),section.querySelector('#blockedAuditRefresh'));
  const details=document.createElement('details');details.id='blockedAuditDetails';
  const summary=document.createElement('summary');summary.appendChild(head.querySelector('h2'));details.appendChild(summary);
  for(const child of Array.from(section.children))if(child.tagName!=='STYLE')details.appendChild(child);
  section.appendChild(details);
  details.addEventListener('toggle',()=>{if(details.open)loadBlockedAudit()});
  $('settingsAuditSlot').appendChild(section);
  $('blockedAuditRefresh').addEventListener('click',()=>loadBlockedAudit('refresh'));
  $('blockedAuditFilter').addEventListener('submit',event=>{event.preventDefault();loadBlockedAudit('search')});
  $('blockedAuditOlder').addEventListener('click',()=>loadBlockedAudit('older'));
  $('blockedAuditNewer').addEventListener('click',()=>loadBlockedAudit('newer'));
}
async function loadBlockedAudit(direction='poll'){
  if(auditBusy||!$('blockedAuditDetails').open)return;auditBusy=true;
  const cursor=direction==='older'?auditNext:direction==='newer'?auditStack[auditStack.length-1]:direction==='poll'?auditCursor:0;
  const query=direction==='search'?$('blockedAuditQuery').value.trim():auditQuery;
  try{
    const data=await api(API_BASE+'/blocked-access?before='+(cursor||0)+'&q='+encodeURIComponent(query));
    if(direction==='older')auditStack.push(auditCursor);else if(direction==='newer')auditStack.pop();else if(direction!=='poll')auditStack=[];
    auditCursor=cursor||0;auditQuery=query;auditNext=data.next;
    const names={6:'TCP',17:'UDP',1:'ICMP'},phase=data.collector?.phase;
    $('blockedAuditState').textContent=!data.enabled?'Logging off':phase==='active'?'Logging active':phase==='storage_error'?'Log storage error':'Collector unavailable';
    if(data.collector?.dropped)$('blockedAuditState').textContent+=' / '+data.collector.dropped+' collector records omitted';
    $('blockedAuditRows').innerHTML=(data.records||[]).map(item=>'<tr><td data-label="Time">'+relayTime(item.recorded_at)+'</td><td data-label="User">'+escapeHtml(item.client_name||'Unknown client')+'</td><td data-label="VPN IP">'+escapeHtml(item.source_ip)+'</td><td data-label="Blocked IP">'+escapeHtml(item.destination_ip)+'</td><td data-label="Protocol / port">'+escapeHtml(names[item.protocol]||item.protocol)+(item.destination_port===null?'':' / '+escapeHtml(item.destination_port))+'</td></tr>').join('')||'<tr><td colspan="5">No blocked access recorded</td></tr>';
    $('blockedAuditNewer').disabled=!auditStack.length;$('blockedAuditOlder').disabled=!auditNext;
  }catch(error){$('blockedAuditState').textContent='Log update failed: '+error.message}
  finally{auditBusy=false}
}
setInterval(()=>{if(!document.hidden&&!$('settingsTab').classList.contains('hidden')&&!auditCursor)loadBlockedAudit()},10000);
function renderBackupDelivery(){const portal=$('BACKUP_DELIVERY').value==='portal';$('BACKUP_PORTAL_TOKEN').closest('label').classList.toggle('hidden',!portal);for(const key of ['TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID'])$(key).closest('label').classList.toggle('hidden',portal)}
let settingsDirty=false,settingsSaving=false,settingsNotice='';
function updateSettingsOverview(){
  const name=$('SERVER_NAME').value.trim(),ip=$('SERVER_PUBLIC_IP').value.trim();$('settingsContext').textContent=[name,ip].filter(Boolean).join(' / ');
  const entries=$('BLOCKED_DEST_IPS').value.split(String.fromCharCode(10)).flatMap(line=>line.split('#')[0].replaceAll(',',' ').replaceAll(';',' ').replaceAll(String.fromCharCode(9),' ').trim().split(' ').filter(Boolean));
  $('settingsBlockCount').textContent=entries.length+(entries.length===1?' entry / ':' entries / ')+($('BLOCKED_DEST_ENABLED').checked?'Enabled':'Off');
  const mode=$('TELEGRAM_BACKUP_ENABLED').checked?($('BACKUP_DELIVERY').value==='portal'?'Portal':'Telegram'):'Local';
  $('settingsBackupSummary').textContent=mode+' / '+($('AUTO_BACKUP_ENABLED').checked?$('AUTO_BACKUP_TIMES').value.trim()||'No schedule':'Manual');
  const output=$('settingsSaveState');output.textContent=settingsSaving?'Saving...':settingsNotice||(settingsDirty?'Unsaved changes':'Saved');output.classList.toggle('warn',!settingsSaving&&(settingsDirty||settingsNotice.includes('failed')));
  $('settingsSaveBtn').disabled=settingsSaving;$('settingsFields').disabled=settingsSaving;
}
function initSettings(){
  const changed=()=>{settingsDirty=true;settingsNotice='';updateSettingsOverview()};
  $('settingsForm').addEventListener('input',changed);$('settingsForm').addEventListener('change',changed);
  window.addEventListener('beforeunload',event=>{if(settingsDirty){event.preventDefault();event.returnValue=''}});
}
$('BACKUP_DELIVERY').addEventListener('change',renderBackupDelivery);
function renderSettings(){$('BACKUP_PORTAL_TOKEN').value='';$('BACKUP_PORTAL_TOKEN').placeholder=state.config.BACKUP_PORTAL_TOKEN_SET?'Saved (leave blank to keep)':'Node API token on portal';for(const key of ['BACKUP_DELIVERY','SERVER_NAME','PORTAL_URL','SERVER_PUBLIC_IP','RELAY_CLIENT_SUBNET','BLOCKED_DEST_IPS','TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID','AUTO_BACKUP_TIMES'])if($(key))$(key).value=state.config[key]||(key==='BACKUP_DELIVERY'?'direct':'');if($('TELEGRAM_BACKUP_ENABLED'))$('TELEGRAM_BACKUP_ENABLED').checked=state.config.TELEGRAM_BACKUP_ENABLED!=='0';if($('AUTO_BACKUP_ENABLED'))$('AUTO_BACKUP_ENABLED').checked=state.config.AUTO_BACKUP_ENABLED==='1';if($('BLOCK_DNS'))$('BLOCK_DNS').checked=state.config.BLOCK_DNS==='1';if($('BLOCK_DOT'))$('BLOCK_DOT').checked=state.config.BLOCK_DOT==='1';$('BLOCKED_DEST_ENABLED').checked=state.config.BLOCKED_DEST_ENABLED===undefined?Boolean($('BLOCKED_DEST_IPS').value.trim()):state.config.BLOCKED_DEST_ENABLED==='1';renderBlockedDestInput();renderBackupDelivery();updateAutoBackupCard();renderApiTokens();settingsDirty=false;updateSettingsOverview()}
function relayTokenClass(value){const v=String(value||'').toLowerCase();if(/\\b(up|enabled|yes|ok|active|running)\\b/.test(v))return 'good';if(/\\b(down|disabled|no|failed|error|missing|not found)\\b/.test(v))return 'bad';if(/\\b(warn|partial|unknown)\\b/.test(v))return 'warn';return 'neutral'}
function highlightRelayStatus(text){return escapeHtml(text).replace(/\\b(UP|DOWN|ENABLED|DISABLED|yes|no|OK|FAILED|ERROR|missing|not found|UNKNOWN|WARN|ACTIVE|RUNNING)\\b/g,(token)=>'<span class="status-token '+relayTokenClass(token)+'">'+token+'</span>')}
function renderRelayConfig(relay){const box=$('relayConfigCard');if(!box)return;const config=String(relay.exit_config||'').trim();if(!config){box.innerHTML='<div class="relay-empty">No imported exit config</div>';return}box.innerHTML='<div class="relay-path">'+escapeHtml(relay.conf_path||'')+'</div><pre class="relay-conf-pre">'+escapeHtml(config)+'</pre>'}
const relayNames={wireguard:'WireGuard UDP',amneziawg:'AmneziaWG UDP',reality:'Xray REALITY'};
let relayLastUpdate=0,relayLastFull=0,relayPollError=false,relayPollInFlight=false,relayRevision=0;
function relayTime(value){const number=Number(value);if(!Number.isSafeInteger(number)||number<=0)return 'Not yet';const date=new Date(number*1000);if(!Number.isFinite(date.getTime()))return 'Unknown';return '<time datetime="'+date.toISOString()+'">'+escapeHtml(date.toLocaleString('vi-VN',{hour12:false}))+'</time>'}
function relayDuration(value){const n=Math.max(0,Math.floor(Number(value)||0)),h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;return (h?h+'h ':'')+(m?m+'m ':'')+s+'s'}
function renderRelayHistory(relay){
  const box=$('relayHistorySummary'),events=$('relayHistoryEvents'),details=$('relayHistoryDetails');if(!box)return;
  const stats=relay.history||{},protocol=relay.protocol||'wireguard';
  if(protocol==='reality'||relay.selected===false){box.innerHTML='<p class="relay-history-note">Not monitored</p>';details.hidden=true;return}
  if(!stats.available||stats.protocol!==protocol){box.innerHTML='<p class="relay-history-note '+(stats.error?'warn':'')+'">'+(stats.error?'History unavailable':'Awaiting monitoring data')+'</p>';details.hidden=true;return}
  const issue=relay.health?.history_error,overdue=Number(stats.last_seen)>0&&Number(stats.observed_at)-Number(stats.last_seen)>180;
  box.innerHTML='<dl class="relay-health-metrics"><div><dt>Confirmed outages</dt><dd class="'+(stats.outages?'warn':'')+'">'+escapeHtml(stats.outages)+'</dd></div><div><dt>Auto-recovered</dt><dd class="'+(stats.auto_recovered?'good':'')+'">'+escapeHtml(stats.auto_recovered)+'</dd></div></dl><dl class="relay-runtime-kv"><div><dt>Detected outage time</dt><dd title="From confirmed failure until recovery or monitoring interruption">'+escapeHtml(relayDuration(stats.downtime_seconds))+'</dd></div><div><dt>Still unresolved</dt><dd>'+escapeHtml(stats.ongoing)+'</dd></div></dl><p class="relay-history-note '+(issue||overdue?'warn':'')+'">'+(issue?'History recording failed; counts may be incomplete':overdue?'Monitoring data overdue':'Recording since '+relayTime(stats.tracking_since))+'</p>';
  const labels={auto_recovered:'Auto-recovered',recovered:'Recovered without reconnect',interrupted:'Monitoring interrupted',open:'Ongoing'};
  const recent=stats.recent||[];details.hidden=!recent.length;
  events.innerHTML=recent.map(item=>'<li><div class="event-head"><span>'+relayTime(item.started_at)+'</span><strong>'+escapeHtml(labels[item.outcome]||'Unknown')+'</strong></div><small>'+escapeHtml(relayDuration((item.closed_at||stats.observed_at)-item.started_at))+' / '+escapeHtml(item.attempts)+' recovery attempts</small></li>').join('');
}
function relayHealthView(relay){
  const protocol=relay.protocol||'wireguard',health=relay.health||{};
  if(relay.selected===false)return {label:'Not selected',tone:'neutral',health:{},available:false};
  const available=health.available&&health.protocol===protocol;
  if(relayPollError)return {label:'Updates unavailable',tone:'warn',health,available};
  if(available&&health.stale)return {label:'Checks overdue',tone:'warn',health,available};
  const labels={healthy_probe:['Connection verified','good'],healthy_retry:['Connection restored','good'],healthy_rx:['Traffic received','good'],checking:['Checking connection','warn'],suspect:['Connection check failed','warn'],reconnecting:['Reconnecting','warn'],recovering:['Waiting to reconnect','warn'],restart_deferred:['Reconnect delayed','warn'],probe_setup_error:['Probe setup error','bad'],retry_cancelled:['Recovery cancelled','neutral'],idle:['Monitoring paused','neutral']};
  if(available){const item=labels[health.state]||['Unknown check status','neutral'];return {label:item[0],tone:item[1],health,available}}
  const label=protocol==='reality'?(relay.tunnel_up?'Tunnel ready':relay.tunnel_running?'Connecting':'Stopped'):(relay.tunnel_up||relay.tunnel_running?'Awaiting connection check':'Stopped');
  return {label,tone:protocol==='reality'&&relay.tunnel_up?'good':'neutral',health,available:false}
}
function renderRelayStatus(relay){
  const box=$('relayHealthCard');if(!box)return;
  const protocol=relay.protocol||'wireguard',runtime=relay.runtime||{},view=relayHealthView(relay),health=view.health;
  const reconnecting=view.available&&['reconnecting','recovering'].includes(health.state);
  const metric=(label,value)=>'<div><dt>'+label+'</dt><dd>'+escapeHtml(value)+'</dd></div>';
  const row=(label,value)=>'<div><dt>'+label+'</dt><dd>'+value+'</dd></div>';
  let html='<div class="relay-health-banner '+view.tone+'"><small>'+escapeHtml(relayNames[protocol]||protocol)+'</small><strong role="status">'+escapeHtml(view.label)+'</strong></div>';
  html+='<dl class="relay-health-metrics">'+metric('Tunnel',reconnecting?'Reconnecting':relay.tunnel_up?'UP':relay.tunnel_running?'Starting':'DOWN')+metric('Route',relay.route_enabled?'Enabled':relay.route_requested?'Pending':'Disabled');
  if(protocol!=='reality')html+=metric('Failed checks',view.available?health.failures:'-')+metric('Recovery attempts',view.available?health.reconnects:'-');
  html+='</dl><dl class="relay-runtime-kv">';
  if(runtime.interface)html+=row('Interface',escapeHtml(runtime.interface));
  if(runtime.endpoint)html+=row('Exit endpoint',escapeHtml(runtime.endpoint));
  if(runtime.client_subnet)html+=row('Client subnet',escapeHtml(runtime.client_subnet));
  if(protocol!=='reality')html+=row('Last check',view.available?relayTime(health.last_check):'Not yet')+row('Last reconnect',view.available?relayTime(health.last_restart):'Not yet');
  if(runtime.handshake)html+=row('Handshake',escapeHtml(runtime.handshake));
  if(runtime.transfer)html+=row('Transfer',escapeHtml(runtime.transfer));
  html+='</dl>';
  if(box._relayHtml!==html){box.innerHTML=html;box._relayHtml=html}
  const raw=$('relayStatusRaw'),status=String(relay.status||'').trim();
  if(raw&&raw._relayText!==status){const top=raw.scrollTop;raw.innerHTML=highlightRelayStatus(status||'No technical status yet');raw.scrollTop=top;raw._relayText=status}
  const sync=$('relayStatusSync');sync.textContent=relayPollError?'Last update failed':relayLastUpdate?'Updated '+new Date(relayLastUpdate).toLocaleTimeString('vi-VN',{hour12:false}):'Waiting for status';sync.classList.toggle('warn',relayPollError);
  renderRelayHistory(relay);
}
function renderRelayActiveLabel(relay){const view=relayHealthView(relay);const recovery=view.available&&['checking','suspect','reconnecting','recovering','restart_deferred'].includes(view.health.state);$('relayActiveLabel').textContent=(relayNames[relay.protocol||'wireguard'])+' / '+(relayBusy?'Updating...':recovery?view.label:relay.tunnel_up?(relay.route_enabled?'Routing enabled':'Tunnel ready'):relay.tunnel_running?'Connecting / reconnecting':'Stopped')}
let relayView='';let relayBusy=false;let realityEditing=false;
function renderRelay(){
  const busy=relayBusy;
  const relay=state.relay||{};const selected=relay.protocol||'wireguard';const running=relay.tunnel_running||relay.tunnel_up;
  const protocols=relay.available_protocols||(state.config?.RELAY_AWG_ENABLED==='0'?['wireguard','reality']:['wireguard','amneziawg','reality']);
  if(!relayView||!protocols.includes(relayView))relayView=protocols.includes(selected)?selected:'wireguard';
  document.querySelectorAll('[data-relay-protocol]').forEach(btn=>{btn.hidden=!protocols.includes(btn.dataset.relayProtocol)});
  const names=relayNames;const profile=relay.profiles?.[relayView]||{};const current=relayView===selected;const name=names[relayView];
  const isReality=relayView==='reality';
  $('relayFilePanel').classList.toggle('hidden',isReality);
  $('relayRawConfig').classList.toggle('hidden',isReality);
  $('relayRawConfig').parentElement.classList.toggle('reality-runtime',isReality);
  $('realityForm').classList.toggle('hidden',!isReality);
  $('realityTestBar').classList.toggle('hidden',!isReality);
  $('relayStatusHeading').textContent=isReality?'Xray runtime':'Active tunnel status';
  $('realityFields').disabled=busy||(current&&(running||relay.route_requested||relay.route_enabled));
  const editing=!profile.imported||realityEditing;
  $('realityFields').classList.toggle('hidden',!editing);
  $('realitySave').hidden=!editing;
  $('realitySave').disabled=$('realityFields').disabled;
  $('realityEdit').hidden=!profile.imported;
  $('realityEdit').disabled=$('realityFields').disabled;
  $('realityEdit').textContent=realityEditing?'Cancel edit':'Edit profile';
  $('realityEdit').setAttribute('aria-expanded',String(editing));
  $('realityDelete').disabled=busy||!current||!profile.imported||running||relay.route_requested||relay.route_enabled;
  $('realityTest').disabled=busy||!current||!relay.tunnel_up;
  if(isReality){
    const ep=profile.endpoint;
    $('realitySummary').innerHTML=ep?[['Server',ep.address+' / '+ep.port],['SNI',ep.sni],['Fingerprint',ep.fingerprint],['Transport','RAW / TCP']].map(([k,v])=>'<dt>'+escapeHtml(k)+'</dt><dd>'+escapeHtml(v)+'</dd>').join(''):'';
    if(!current||!relay.tunnel_up)$('realityTestResult').textContent='';
  }
  document.querySelectorAll('[data-relay-protocol]').forEach((btn)=>{const active=btn.dataset.relayProtocol===relayView;btn.classList.toggle('active',active);btn.setAttribute('aria-selected',String(active));btn.disabled=busy});
  renderRelayActiveLabel(relay);
  $('relayProfileTitle').textContent=name;$('relayProfileState').textContent=(profile.imported?'Config imported':'No config')+' / '+(current?'Selected':'Standby');
  $('relaySelectBtn').disabled=busy||current||running||relay.route_requested||relay.route_enabled;$('relaySelectBtn').textContent=current?'Selected':'Use this tunnel';
  $('relayImportBtn').disabled=busy||(current&&(running||relay.route_enabled));$('relayDeleteConfigBtn').disabled=busy||!current||!profile.imported||running||relay.route_enabled;
  $('relayTunnelLabel').textContent=isReality?'xray-exit / TUN':relayView==='amneziawg'?'awg-exit / UDP':'wg-exit / UDP';
  $('RELAY_MASTER').checked=!!(relay.route_enabled||relay.route_requested);$('RELAY_MASTER').disabled=busy||(!relay.imported&&!relay.route_enabled);
  $('RELAY_TUNNEL').checked=current&&!!running;$('RELAY_ROUTE').checked=current&&!!(relay.route_enabled||relay.route_requested);
  for(const id of ['RELAY_TUNNEL','RELAY_ROUTE'])$(id).disabled=busy||!current||!profile.imported;
  document.querySelectorAll('.relay-action').forEach((btn)=>btn.disabled=busy||!current||!profile.imported);
  $('relayRefreshBtn').disabled=busy;renderRelayConfig(profile);renderRelayStatus(isReality&&!current?{protocol:'reality',selected:false,status:'Xray not selected'}:relay)
  $('relayLogsBtn').hidden=relayView==='wireguard';$('relayLogsBtn').disabled=busy;
  $('relayLogsBtn').textContent=isReality?'Xray logs':'AmneziaWG logs';
}
async function relayRequest(action,protocol=state.relay?.protocol||'wireguard'){
  if(relayBusy)return;relayRevision++;relayBusy=true;renderRelay();
  try{const data=await api(API_ENDPOINTS.relayAction,{method:'POST',body:JSON.stringify({action,protocol})});state.config=data.config;state.relay=data.relay;relayLastFull=relayLastUpdate=Date.now();relayPollError=false;return data}
  catch(error){toast(error.message);try{const data=await api(API_BASE+'/relay');state.relay=data.relay}catch{}throw error}
  finally{relayBusy=false;renderRelay()}
}
function bindRelaySwitch(id,onAction,offAction,onToast,offToast){$(id).addEventListener('change',async()=>{const checked=$(id).checked;renderRelay();try{await relayRequest(checked?onAction:offAction);toast(checked?onToast:offToast)}catch{}})}
async function load(){const data=await api(API_ENDPOINTS.state);state=data;relayLastFull=relayLastUpdate=Date.now();renderClients();renderSettings();renderRelay()}
function activateTab(btn){document.querySelectorAll('.tab').forEach((b)=>b.classList.remove('active'));btn.classList.add('active');for(const name of ['clients','relay','settings'])$(name+'Tab').classList.toggle('hidden',btn.dataset.tab!==name);document.querySelector('.app-shell').classList.toggle('settings-active',btn.dataset.tab==='settings');if(btn.dataset.tab==='relay')refreshRelayStatus(true);if(btn.dataset.tab==='settings')loadBlockedAudit('refresh')}
document.querySelectorAll('.tab').forEach((btn)=>btn.addEventListener('click',()=>activateTab(btn)));
document.querySelectorAll('.filter-pill').forEach((btn)=>btn.addEventListener('click',()=>{activeClientFilter=btn.dataset.filter||'all';renderClients()}));
$('clientList').addEventListener('change',async(e)=>{if(!e.target.matches('input[type="checkbox"]'))return;const input=e.target;const ip=input.dataset.ip;if(pendingToggles[ip]){input.checked=pendingToggles[ip].previousChecked;return}const nextChecked=input.checked;const previousChecked=!nextChecked;const seq=++toggleSeq;pendingToggles[ip]={previousChecked,nextChecked,seq};input.checked=previousChecked;input.disabled=true;const row=input.closest('.client-row');const label=input.closest('.switch');if(label)label.classList.add('is-pending');const status=row&&row.querySelector('.status span');if(status)status.textContent='updating';try{const data=await api(API_ENDPOINTS.clientStatus(ip),{method:'POST',body:JSON.stringify({status:nextChecked?'active':'disabled'})});if(!pendingToggles[ip]||pendingToggles[ip].seq!==seq)return;mergeClientResult(ip,!nextChecked,data.clients);delete pendingToggles[ip];toast(nextChecked?'Client active':'Client disabled');renderClients()}catch(error){if(pendingToggles[ip]&&pendingToggles[ip].seq===seq)delete pendingToggles[ip];toast(error.message);renderClients()}});
$('clientList').addEventListener('click',async(e)=>{const del=e.target.closest('.client-delete');if(del){if(!confirm('Xoa client nay khoi database?'))return;del.disabled=true;try{const data=await api(API_ENDPOINTS.clientDelete(del.dataset.ip),{method:'DELETE'});state.clients=data.clients||[];renderClients();toast('Da xoa client khoi database')}catch(error){toast(error.message)}finally{del.disabled=false}return}const open=e.target.closest('.renew-open');if(open){const panel=document.querySelector('[data-panel-ip="'+open.dataset.ip+'"]');if(panel)panel.classList.toggle('hidden');return}const display=e.target.closest('.date-display');if(display){openDatePicker(display.dataset.ip,display);return}const quick=e.target.closest('.renew-quick-btn');if(quick){setPickerDate(quick.dataset.ip,addClientMonths(pickerDate(quick.dataset.ip),Number(quick.dataset.months)));return}});
document.addEventListener('click',(e)=>{const box=$('datePickerPopover');const display=e.target.closest('.date-display');if(display)return;if(box&&e.target.closest('#datePickerPopover')){const close=e.target.closest('.picker-close');if(close){closeDatePicker();return}const day=e.target.closest('.date-day');if(day&&activeDatePickerIp){const date=pickerDate(activeDatePickerIp);date.setDate(Number(day.dataset.day));setPickerDate(activeDatePickerIp,date)}return}closeDatePicker()});
document.addEventListener('keydown',(e)=>{if(e.key==='Escape')closeDatePicker()});
document.addEventListener('change',(e)=>{const box=e.target.closest('#datePickerPopover');if(!box||!activeDatePickerIp)return;const date=pickerDate(activeDatePickerIp);if(e.target.matches('.picker-month')){const month=Number(e.target.value);const maxDay=new Date(date.getFullYear(),month+1,0).getDate();date.setMonth(month,Math.min(date.getDate(),maxDay));setPickerDate(activeDatePickerIp,date);return}if(e.target.matches('.time-row input')){const [hh,mm]=String(e.target.value||'00:00').split(':').map(Number);date.setHours(Number.isFinite(hh)?hh:0,Number.isFinite(mm)?mm:0,0,0);setPickerDate(activeDatePickerIp,date)}});
document.addEventListener('input',(e)=>{const box=e.target.closest('#datePickerPopover');if(!box||!activeDatePickerIp)return;if(e.target.matches('.picker-year')){const year=Number(e.target.value);if(!Number.isFinite(year)||year<2020||year>2099)return;const date=pickerDate(activeDatePickerIp);const maxDay=new Date(year,date.getMonth()+1,0).getDate();date.setFullYear(year,date.getMonth(),Math.min(date.getDate(),maxDay));setPickerDate(activeDatePickerIp,date)}});
window.addEventListener('resize',()=>{if(!activeDatePickerIp)return;const anchor=document.querySelector('.date-display[data-ip="'+activeDatePickerIp+'"]');positionDatePicker(anchor)});
$('clientList').addEventListener('submit',async(e)=>{if(!e.target.matches('.renew-manual'))return;e.preventDefault();const form=e.target;const value=new FormData(form).get('expires_at');if(!value){toast('Chon thoi gian het han');return}const button=form.querySelector('button[type="submit"]');button.disabled=true;try{const data=await api(API_ENDPOINTS.clientExpiry(form.dataset.ip),{method:'POST',body:JSON.stringify({expires_at:value})});state.clients=data.clients;closeDatePicker();renderClients();toast('Da luu thoi gian het han')}catch(error){toast(error.message)}finally{button.disabled=false}});$('AUTO_BACKUP_ENABLED').addEventListener('change',updateAutoBackupCard);
$('BLOCKED_DEST_ENABLED').addEventListener('change',renderBlockedDestInput);
$('settingsForm').addEventListener('submit',async(e)=>{
  e.preventDefault();if(settingsSaving)return;
  const payload=Object.fromEntries(new FormData(e.target).entries());
  for(const key of ['TELEGRAM_BACKUP_ENABLED','AUTO_BACKUP_ENABLED','BLOCKED_DEST_ENABLED','BLOCK_DNS','BLOCK_DOT'])payload[key]=$(key).checked?'1':'0';
  payload.BLOCKED_DEST_IPS=$('BLOCKED_DEST_IPS').value;
  settingsSaving=true;settingsNotice='';updateSettingsOverview();
  try{const data=await api(API_ENDPOINTS.settings,{method:'POST',body:JSON.stringify(payload)});state.config=data.config;settingsNotice=data.result?.ok===false?'Saved / apply failed':'Saved just now';renderSettings();toast(data.result?.ok===false?'Settings saved; firewall sync failed':'Settings saved')}
  catch(error){settingsDirty=true;settingsNotice='Save failed';toast(error.message)}
  finally{settingsSaving=false;updateSettingsOverview();renderBlockedDestInput()}
});
$('apiTokenForm').addEventListener('submit',async(e)=>{e.preventDefault();const btn=e.target.querySelector('button');btn.disabled=true;try{const name=$('apiTokenName').value.trim();const data=await api(API_ENDPOINTS.tokens,{method:'POST',body:JSON.stringify({name})});state.api_tokens=data.tokens||[];$('apiTokenName').value='';renderApiTokens();if(data.token){await copyText(data.token);toast('Token created and copied')}}catch(error){toast(error.message)}finally{btn.disabled=false}});
$('apiTokenList').addEventListener('click',async(e)=>{const copy=e.target.closest('.api-token-copy');const del=e.target.closest('.api-token-delete');if(copy){copy.disabled=true;try{const data=await api(API_ENDPOINTS.tokenCopy(copy.dataset.id));await copyText(data.token);toast('Token copied')}catch(error){toast(error.message)}finally{copy.disabled=false}return}if(del){if(!confirm('Delete this API token?'))return;del.disabled=true;try{const data=await api(API_ENDPOINTS.token(del.dataset.id),{method:'DELETE'});state.api_tokens=data.tokens||[];renderApiTokens();toast('Token deleted')}catch(error){toast(error.message)}finally{del.disabled=false}}});
bindRelaySwitch('RELAY_MASTER','relay-enable','relay-disable','Relay enabled','Relay disabled');
bindRelaySwitch('RELAY_TUNNEL','relay-tunnel-up','relay-tunnel-down','Tunnel started','Tunnel stopped');
bindRelaySwitch('RELAY_ROUTE','relay-on','relay-off','Route enabled','Route disabled');
$('relayDeleteConfigBtn').addEventListener('click',async()=>{if(!confirm('Delete this tunnel config?'))return;try{await relayRequest('relay-delete-config');toast('Relay config deleted')}catch{}});
document.querySelectorAll('[data-relay-protocol]').forEach((btn)=>btn.addEventListener('click',()=>{relayView=btn.dataset.relayProtocol;$('relayConfFile').value='';renderRelay()}));
$('relaySelectBtn').addEventListener('click',async()=>{try{await relayRequest('relay-select',relayView);toast('Tunnel selected')}catch{}});
async function refreshRelayStatus(full=false,notify=false){
  if(relayPollInFlight||relayBusy)return;
  relayPollInFlight=true;const revision=relayRevision,controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
  try{
    const snapshot=full||(state.relay?.protocol==='reality'&&state.relay?.tunnel_running&&!state.relay?.tunnel_up)||Date.now()-relayLastFull>=15000;
    const data=await api(API_BASE+(snapshot?'/relay':'/relay/health'),{signal:controller.signal});
    if(revision!==relayRevision||relayBusy)return;
    if(snapshot){state.relay=data.relay;relayLastFull=Date.now()}else if(data.health){const previous=state.relay.health;state.relay.health=data.health;if(data.history)state.relay.history=data.history;if((data.health.available&&data.health.last_restart!==previous?.last_restart)||(data.health.protocol&&data.health.protocol!==state.relay.protocol))relayLastFull=0}
    relayLastUpdate=Date.now();relayPollError=false;
    if(snapshot)renderRelay();else{renderRelayStatus(relayView==='reality'&&state.relay.protocol!=='reality'?{protocol:'reality',selected:false,status:'Xray not selected'}:state.relay);renderRelayActiveLabel(state.relay)}
  }catch(error){if(revision===relayRevision&&!relayBusy){relayPollError=true;renderRelayStatus(state.relay);if(notify)toast(error.message)}}
  finally{clearTimeout(timer);relayPollInFlight=false}
}
$('relayRefreshBtn').addEventListener('click',()=>refreshRelayStatus(true,true));
$('relayLogsBtn').addEventListener('click',async()=>{try{const data=await api(API_BASE+'/relay/'+relayView+'/logs');$('relayRuntimeLogs').textContent=data.logs||'No logs';$('relayLogsDetails').hidden=false;$('relayLogsDetails').open=true}catch(error){toast(error.message)}});
setInterval(()=>{if(document.hidden||$('relayTab').classList.contains('hidden'))return;refreshRelayStatus()},2000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!$('relayTab').classList.contains('hidden'))refreshRelayStatus(true)});
$('realityEdit').addEventListener('click',()=>{
  realityEditing=!realityEditing;
  $('realityForm').reset();
  renderRelay();
});
$('realityForm').addEventListener('submit',async(e)=>{
  e.preventDefault();if(relayBusy)return;
  const payload={link:new FormData(e.target).get('link')};
  relayBusy=true;renderRelay();
  try{const data=await api(API_BASE+'/relay/reality/profile',{method:'POST',body:JSON.stringify(payload)});state.relay=data.relay;e.target.reset();realityEditing=false;$('realityTestResult').textContent='';toast('Xray profile saved')}
  catch(error){toast(error.message)}finally{relayBusy=false;renderRelay()}
});
$('realityDelete').addEventListener('click',async()=>{if(!confirm('Delete this Xray profile?'))return;try{await relayRequest('relay-delete-config','reality');toast('Xray profile deleted')}catch{}});
$('realityTest').addEventListener('click',async()=>{try{
  $('realityTestResult').textContent='Testing...';
  const data=await relayRequest('relay-reality-test','reality');
  $('realityTestResult').textContent='TCP egress: '+String(data?.relay?.last_result?.stdout||'').trim().replace(/^ip=/,'');
}catch{$('realityTestResult').textContent='TCP test failed'}});

$('relayImportForm').addEventListener('submit',async(e)=>{e.preventDefault();if(relayBusy)return;const file=$('relayConfFile').files[0];if(!file){toast('Choose a config file');return}const form=new FormData();form.append('relayConf',file);relayBusy=true;renderRelay();try{const res=await fetch(API_ENDPOINTS.relayImport+'?protocol='+relayView,{method:'POST',body:form});const data=await res.json();if(!res.ok||data.ok===false)throw new Error(data.error||'Import failed');state.config=data.config;state.relay=data.relay;$('relayConfFile').value='';toast('Relay config imported')}catch(error){toast(error.message)}finally{relayBusy=false;renderRelay()}});
document.querySelectorAll('.relay-action').forEach((btn)=>btn.addEventListener('click',async()=>{try{await relayRequest(btn.dataset.action);toast('Tunnel restarted')}catch{}}));
$('clientSyncBtn').addEventListener('click',async()=>{const btn=$('clientSyncBtn');btn.disabled=true;try{const data=await api(API_ENDPOINTS.clientSync,{method:'POST',body:'{}'});state.clients=data.clients||state.clients;renderClients();const missing=data.result?.missing?.length||0;toast(missing?'Tim thay '+missing+' client da xoa khoi wg0':'Danh sach client da dong bo')}catch(error){toast(error.message)}finally{btn.disabled=false}});
$('expiryCheckBtn').addEventListener('click',async()=>{const btn=$('expiryCheckBtn');btn.disabled=true;try{const data=await api(API_ENDPOINTS.expiryCheck,{method:'POST',body:'{}'});state.clients=data.clients||state.clients;renderClients();const count=data.result?.newly_expired?.length||0;toast(count?'Da dua '+count+' user ve expired':'Khong co user moi het han')}catch(error){toast(error.message)}finally{btn.disabled=false}});
$('backupBtn').addEventListener('click',async()=>{
  const button=$('backupBtn');if(button.disabled)return;button.disabled=true;
  try{const data=await api(API_ENDPOINTS.backup,{method:'POST',body:'{}'});const result=data.backup?.telegram;toast(result?.via==='portal'?(result.ok?(result.state==='sent'?'Backup already sent':'Backup queued on portal'):'Backup saved locally; portal upload failed'):result?.skipped?'Backup saved locally':result?.ok?'Backup sent to Telegram':'Backup saved locally; Telegram delivery failed')}
  catch(error){toast(error.message)}finally{button.disabled=false}
});
$('restoreForm').addEventListener('submit',async(e)=>{
  e.preventDefault();const button=e.target.querySelector('button[type=submit]');if(button.disabled)return;
  const file=$('restoreFile').files[0];if(!file){toast('Choose backup file');return}button.disabled=true;
  try{const form=new FormData();form.append('backup',file);const res=await fetch(API_ENDPOINTS.restore,{method:'POST',body:form});const data=await res.json();if(!res.ok||data.ok===false)throw new Error(data.error||'Restore failed');await load();settingsNotice='';updateSettingsOverview();toast('Restore complete')}
  catch(error){toast(error.message)}finally{button.disabled=false}
});
initSidebar();initScrollHoverGuard();initBlockedAudit();initSettings();load().catch((error)=>toast(error.message));`; }

async function handleApi(req, res) {
  const config = loadConfig();
  if (!isApiAuthenticated(req, config)) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
  const url = new URL(req.url, "http://wg-captive.local");
  const pathname = url.pathname;
  const jsonBody = async () => JSON.parse(await readBody(req) || "{}");
  const clientsPayload = async (extra = {}) => ({ ok: true, clients: loadClients(config), ...extra });

  if (req.method === "GET" && pathname === "/api/v1/blocked-access") {
    const before = url.searchParams.get("before") || "0", q = (url.searchParams.get("q") || "").trim();
    if (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)) || q.length > 128) return sendJson(res, 400, { ok: false, error: "Invalid log filter" });
    const where = ["recorded_at >= " + (Math.floor(Date.now() / 1000) - 7 * 86400)];
    if (Number(before)) where.push("id < " + Number(before));
    if (q) where.push(`(instr(lower(client_name),lower(${sqlQuote(q)}))>0 OR source_ip=${sqlQuote(q)} OR destination_ip=${sqlQuote(q)})`);
    const rows = sqliteRows(config, `SELECT id,recorded_at,source_ip,client_name,destination_ip,protocol,destination_port FROM blocked_access WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 51`);
    let collector = { phase: "unavailable" };
    try { collector = JSON.parse(fs.readFileSync(config.BLOCKED_LOG_STATUS || "/run/wg-captive-blocklog/status.json", "utf8")); } catch {}
    const fresh = Number.isFinite(collector.observed_at) && Math.abs(Date.now() / 1000 - collector.observed_at) < 20;
    return sendJson(res, 200, { ok: true, records: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null,
      collector: { phase: fresh ? collector.phase : "unavailable", dropped: Number(collector.dropped) || 0 }, enabled: config.BLOCKED_DEST_ENABLED !== "0" && Boolean(config.BLOCKED_DEST_IPS?.trim()) });
  }

  if (req.method === "GET" && pathname === "/api/v1") {
    return sendJson(res, 200, { ok: true, version: "v1", auth: "Bearer ADMIN_API_TOKEN or admin cookie", endpoints: {
      state: "GET /api/v1/state",
      clients: "GET /api/v1/clients",
      client_get: "GET /api/v1/clients/{ip}",
      client_delete: "DELETE /api/v1/clients/{ip} (only when missing from wg0)",
      client_sync: "POST /api/v1/clients/sync",
      client_status: "POST /api/v1/clients/{ip}/status { status: active|disabled }",
      client_expiry: "POST /api/v1/clients/{ip}/expiry { expires_at: ISO-8601 }",
      captive_token: "GET /api/v1/captive-token/{token}",
      settings_get: "GET /api/v1/settings",
      settings_update: "POST /api/v1/settings",
      tokens_get: "GET /api/v1/tokens",
      tokens_create: "POST /api/v1/tokens { name }",
      token_copy: "GET /api/v1/tokens/{id}/copy",
      token_delete: "DELETE /api/v1/tokens/{id}",
      expiry_check: "POST /api/v1/expiry/check",
      relay_get: "GET /api/v1/relay",
      blocked_access: "GET /api/v1/blocked-access?q=user-or-ip&before=id",
      relay_health: "GET /api/v1/relay/health",
      relay_action: "POST /api/v1/relay/action { action }",
      relay_import: "POST /api/v1/relay/import multipart relayConf",
      backup: "POST /api/v1/backup",
      restore: "POST /api/v1/restore multipart backup",
      sync: "POST /api/v1/sync"
    } });
  }

  if (req.method === "GET" && (pathname === "/api/v1/state" || pathname === "/api/state")) {
    return sendJson(res, 200, { ok: true, config: publicConfig(config), clients: loadClients(config), relay: relayStatus(config), api_tokens: dbListApiTokens(config) });
  }
  if (req.method === "GET" && pathname === "/api/v1/clients") return sendJson(res, 200, await clientsPayload());
  if (req.method === "POST" && pathname === "/api/v1/clients/sync") {
    const result = syncWgEasyClientsToDb(config);
    if (!result.available) return sendJson(res, 503, { ok: false, error: "WireGuard client source is unavailable" });
    return sendJson(res, 200, { ok: true, result, clients: loadClients(config) });
  }
  const clientGetMatch = pathname.match(/^\/api\/v1\/clients\/([^/]+)$/);
  if (req.method === "DELETE" && clientGetMatch) {
    const ip = decodeURIComponent(clientGetMatch[1]);
    if (!isValidIp(ip)) return sendJson(res, 400, { ok: false, error: "Invalid IP address" });
    const source = syncWgEasyClientsToDb(config);
    if (!source.available) return sendJson(res, 503, { ok: false, error: "WireGuard client source is unavailable; deletion was not performed" });
    const row = loadDbClients(config).find((item) => item.ip === ip);
    if (!row) return sendJson(res, 404, { ok: false, error: "Client not found" });
    if (Number(row.source_present) !== 0) return sendJson(res, 409, { ok: false, error: "Client still exists in WireGuard source" });
    dbDeleteMissingClient(config, ip);
    const result = await queueAgentSync();
    return sendJson(res, 200, await clientsPayload({ result }));
  }
  if (req.method === "GET" && clientGetMatch) {
    const ip = decodeURIComponent(clientGetMatch[1]);
    if (!isValidIp(ip)) return sendJson(res, 400, { ok: false, error: "Invalid IP address" });
    const client = loadClients(config).find((item) => item.ip === ip);
    if (!client) return sendJson(res, 404, { ok: false, error: "Client not found", ip });
    return sendJson(res, 200, { ok: true, client });
  }
  const captiveTokenMatch = pathname.match(/^\/api\/v1\/captive-token\/([^/]+)$/);
  if (req.method === "GET" && captiveTokenMatch) {
    const token = decodeURIComponent(captiveTokenMatch[1]);
    const row = dbGetRedirectToken(config, token);
    if (!row) return sendJson(res, 404, { ok: false, error: "Token not found or expired" });
    const current = loadClients(config).find((item) => item.ip === row.client_ip) || null;
    return sendJson(res, 200, {
      ok: true,
      token: { token_expires_at: row.token_expires_at, created_at: row.created_at },
      client: {
        node: row.node_name,
        ip: row.client_ip,
        name: current?.name || row.client_name || row.client_ip,
        status: current?.status || row.status || "unknown",
        expires_at: current?.expires_at || row.client_expires_at || "",
        disabled: Boolean(current?.disabled),
        expired: Boolean(current?.expired)
      }
    });
  }
  if (req.method === "GET" && pathname === "/api/v1/settings") return sendJson(res, 200, { ok: true, config: publicConfig(config) });
  if (req.method === "GET" && pathname === "/api/v1/relay/health") return sendJson(res, 200, { ok: true, health: readWatchdogHealth(config), history: relayHistorySummary(config) });
  if (req.method === "GET" && pathname === "/api/v1/relay") return sendJson(res, 200, { ok: true, relay: relayStatus(config), config: publicConfig(config) });

  if (req.method === "POST" && (pathname === "/api/v1/sync" || pathname === "/api/sync")) return sendJson(res, 200, { ok: true, result: await queueAgentSync() });

  const clientStatusMatch = pathname.match(/^\/api\/v1\/clients\/([^/]+)\/status$/);
  if (req.method === "POST" && (clientStatusMatch || pathname === "/api/toggle")) {
    if (config.EXPIRED_URL) return sendJson(res, 400, { ok: false, error: "Expired peers are managed by EXPIRED_URL API mode" });
    const body = await jsonBody();
    const ip = clientStatusMatch ? decodeURIComponent(clientStatusMatch[1]) : String(body.ip || "").trim();
    if (!isValidIp(ip)) return sendJson(res, 400, { ok: false, error: "Invalid IP address" });
    const status = String(body.status || "").trim().toLowerCase();
    const disabled = status ? status === "disabled" : Boolean(body.captive);
    if (status && !["active", "disabled"].includes(status)) return sendJson(res, 400, { ok: false, error: "status must be active or disabled" });
    setCaptive(config, ip, disabled);
    const result = await queueAgentSync();
    return sendJson(res, 200, await clientsPayload({ result }));
  }

  const clientExpiryMatch = pathname.match(/^\/api\/v1\/clients\/([^/]+)\/expiry$/);
  if (req.method === "POST" && (clientExpiryMatch || pathname === "/api/expiry/set")) {
    const body = await jsonBody();
    const ip = clientExpiryMatch ? decodeURIComponent(clientExpiryMatch[1]) : String(body.ip || "").trim();
    if (!isValidIp(ip)) return sendJson(res, 400, { ok: false, error: "Invalid IP address" });
    const expiry = setClientExpiry(config, ip, body.expires_at);
    const result = await queueAgentSync();
    return sendJson(res, 200, await clientsPayload({ expiry, result }));
  }

  if (req.method === "POST" && pathname === "/api/v1/expiry/check") {
    return sendJson(res, 200, { ok: true, result: await runExpiryCheck(config), clients: loadClients(config) });
  }

  if (req.method === "POST" && pathname === "/api/expiry/extend") {
    const body = await jsonBody();
    const ip = String(body.ip || "").trim();
    if (!isValidIp(ip)) return sendJson(res, 400, { ok: false, error: "Invalid IP address" });
    const expiry = extendClientExpiry(config, ip, Number(body.months));
    const result = await queueAgentSync();
    return sendJson(res, 200, await clientsPayload({ expiry, result }));
  }

  if (req.method === "GET" && pathname === "/api/v1/tokens") {
    if (!isAuthenticated(req)) return sendJson(res, 401, { ok: false, error: "Admin session required" });
    return sendJson(res, 200, { ok: true, tokens: dbListApiTokens(config) });
  }

  if (req.method === "POST" && pathname === "/api/v1/tokens") {
    if (!isAuthenticated(req)) return sendJson(res, 401, { ok: false, error: "Admin session required" });
    const body = await jsonBody();
    const created = dbCreateApiToken(config, body.name);
    return sendJson(res, 200, { ok: true, token: created.token, item: created.item, tokens: dbListApiTokens(config) });
  }

  const tokenCopyMatch = pathname.match(/^\/api\/v1\/tokens\/([^/]+)\/copy$/);
  if (req.method === "GET" && tokenCopyMatch) {
    if (!isAuthenticated(req)) return sendJson(res, 401, { ok: false, error: "Admin session required" });
    const item = dbGetApiToken(config, decodeURIComponent(tokenCopyMatch[1]));
    if (!item) return sendJson(res, 404, { ok: false, error: "Token not found" });
    return sendJson(res, 200, { ok: true, token: item.token });
  }

  const tokenDeleteMatch = pathname.match(/^\/api\/v1\/tokens\/([^/]+)$/);
  if (req.method === "DELETE" && tokenDeleteMatch) {
    if (!isAuthenticated(req)) return sendJson(res, 401, { ok: false, error: "Admin session required" });
    dbDeleteApiToken(config, decodeURIComponent(tokenDeleteMatch[1]));
    return sendJson(res, 200, { ok: true, tokens: dbListApiTokens(config) });
  }

  if (req.method === "POST" && (pathname === "/api/v1/settings" || pathname === "/api/settings")) {
    const body = await jsonBody();
    const keys = ["BACKUP_DELIVERY","BACKUP_PORTAL_TOKEN","SERVER_NAME","PORTAL_URL","PORTAL_IP","SERVER_PUBLIC_IP","RELAY_CLIENT_SUBNET","BLOCKED_DEST_ENABLED","BLOCKED_DEST_IPS","BLOCK_DNS","BLOCK_DOT","TELEGRAM_BOT_TOKEN","TELEGRAM_CHAT_ID","TELEGRAM_BACKUP_ENABLED","AUTO_BACKUP_ENABLED","AUTO_BACKUP_TIMES","EXPIRY_CHECK_TIMES","EXPIRY_CHECK_ENABLED","REDIRECT_TOKEN_CLEANUP_TIMES","ADMIN_API_TOKEN"];
    const patch = {};
    for (const key of keys) if (body[key] !== undefined) patch[key] = String(body[key]).trim();
    if (patch.BLOCKED_DEST_ENABLED !== undefined && !/^[01]$/.test(patch.BLOCKED_DEST_ENABLED)) {
      return sendJson(res, 400, { ok: false, error: "Invalid destination blocking toggle" });
    }
    if (patch.SERVER_NAME !== undefined && !/^[A-Za-z0-9_.-]{1,80}$/.test(patch.SERVER_NAME)) {
      return sendJson(res, 400, { ok: false, error: "Server name must use only letters, numbers, dot, underscore, or hyphen" });
    }
    if (patch.PORTAL_URL !== undefined) {
      try {
        const resolvedIp = await resolvePortalIp(patch.PORTAL_URL);
        if (!resolvedIp) return sendJson(res, 400, { ok: false, error: "Cannot resolve Portal URL" });
        patch.PORTAL_IP = resolvedIp;
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: `Cannot resolve Portal URL: ${error.message}` });
      }
    }
    if (patch.BACKUP_DELIVERY !== undefined && !["direct", "portal"].includes(patch.BACKUP_DELIVERY)) return sendJson(res, 400, { ok: false, error: "Invalid backup delivery mode" });
    if (patch.BACKUP_PORTAL_TOKEN !== undefined) {
      patch.BACKUP_PORTAL_TOKEN = patch.BACKUP_PORTAL_TOKEN.trim();
      if (!patch.BACKUP_PORTAL_TOKEN) delete patch.BACKUP_PORTAL_TOKEN;
      else if (!/^[A-Za-z0-9_.-]{16,512}$/.test(patch.BACKUP_PORTAL_TOKEN)) return sendJson(res, 400, { ok: false, error: "Invalid portal node API token" });
    }
    saveConfigPatch(patch);
    if (body.EXPIRY_CHECK_TIMES !== undefined || body.EXPIRY_CHECK_ENABLED !== undefined) scheduleExpiryCheckLoop();
    if (body.REDIRECT_TOKEN_CLEANUP_TIMES !== undefined) scheduleRedirectTokenCleanupLoop();
    const firewallKeys = ["PORTAL_URL","PORTAL_IP","BLOCKED_DEST_ENABLED","BLOCKED_DEST_IPS","BLOCK_DNS","BLOCK_DOT"];
    const result = firewallKeys.some((key) => body[key] !== undefined) ? await queueAgentSync() : undefined;
    return sendJson(res, 200, { ok: true, config: publicConfig(loadConfig()), result });
  }

  if (req.method === "GET" && pathname === "/api/v1/relay/reality/logs") {
    const { stdout } = await execFilePromise("journalctl", ["-u", "wg-captive-reality", "-n", "60", "--no-pager", "-o", "cat"], { timeout: 3000 });
    const logs = stdout.replace(/[a-z0-9_-]{43}/gi, "[redacted]").replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "[redacted]");
    return sendJson(res, 200, { ok: true, logs: logs.slice(-16000) });
  }
  if (req.method === "GET" && pathname === "/api/v1/relay/amneziawg/logs") {
    const unit = "wg-captive-amneziawg";
    const { stdout: logs } = await execFilePromise("journalctl", ["-u", unit, "-n", "60", "--no-pager", "-o", "cat"], { timeout: 3000 });
    return sendJson(res, 200, { ok: true, logs: logs.slice(-16000) });
  }
  if (req.method === "POST" && (pathname === "/api/v1/relay/action" || pathname === "/api/relay/action" || pathname === "/api/relay/settings")) {
    const body = await jsonBody();
    let action = String(body.action || "").trim();
    if (!action && pathname === "/api/relay/settings") action = String(body.RELAY_ENABLED || "0") === "1" ? "relay-enable" : "relay-disable";
    const result = await queueRelayOperation(async () => {
      const current = loadConfig();
      if (action !== "relay-select" && body.protocol && relayProtocol(body.protocol) !== (current.RELAY_PROTOCOL || "wireguard")) throw new Error("Select this tunnel before changing its state");
      return runRelayAction(action, body.protocol);
    }, { wait: false });
    const nextConfig = loadConfig();
    const relay = relayStatus(nextConfig);
    relay.last_result = result;
    return sendJson(res, 200, { ok: true, config: publicConfig(nextConfig), relay });
  }

  if (req.method === "POST" && pathname === "/api/v1/relay/reality/profile") {
    const body = await jsonBody();
    const content = typeof body.link === "string" ? body.link : JSON.stringify(body.profile);
    const relay = await queueRelayOperation(() => importRelayConf(loadConfig(), content, "reality"), { wait: false });
    return sendJson(res, 200, { ok: true, relay });
  }
  if (req.method === "POST" && (pathname === "/api/v1/relay/import" || pathname === "/api/relay/import")) {
    const body = await readBodyBuffer(req);
    const file = parseMultipart(req, body, "relayConf");
    if (!file) return sendJson(res, 400, { ok: false, error: "Missing relay .conf file" });
    const protocol = relayProtocol(url.searchParams.get("protocol") || "wireguard");
    const relay = await queueRelayOperation(() => importRelayConf(loadConfig(), file, protocol));
    return sendJson(res, 200, { ok: true, config: publicConfig(loadConfig()), relay });
  }

  if (req.method === "POST" && (pathname === "/api/v1/backup" || pathname === "/api/backup")) return sendJson(res, 200, { ok: true, backup: await createBackup(config, true) });
  if (req.method === "POST" && (pathname === "/api/v1/restore" || pathname === "/api/restore")) {
    const body = await readBodyBuffer(req);
    const file = parseMultipart(req, body);
    if (!file) return sendJson(res, 400, { ok: false, error: "Missing backup file" });
    return sendJson(res, 200, { ok: true, result: await queueRelayOperation(() => restoreBackup(loadConfig(), file)) });
  }
  return sendJson(res, 404, { ok: false, error: "Not found" });
}

async function handle(req, res) {
  try {
    if (req.method === "GET" && (req.url === "/favicon.svg" || req.url === "/favicon.ico")) {
      res.writeHead(200, noStoreHeaders({ "Content-Type": "image/svg+xml; charset=utf-8" }));
      return res.end(faviconSvg());
    }
    if (req.url.startsWith("/api/")) return handleApi(req, res);
    if (req.method === "GET" && req.url === "/login") {
      if (!passwordHashConfigured()) return sendHtml(res, 200, setupPasswordPage());
      return isAuthenticated(req) ? redirect(res, "/") : sendHtml(res, 200, loginPage());
    }
    if (req.method === "POST" && req.url === "/logout") {
      res.writeHead(303, noStoreHeaders({ "Set-Cookie": "wg_captive_admin=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0", Location: "/login" }));
      return res.end();
    }
    if (req.method === "POST" && req.url === "/login") {
      const params = new URLSearchParams(await readBody(req));
      const password = String(params.get("password") || "");
      if (!passwordHashConfigured()) {
        const confirm = String(params.get("password_confirm") || "");
        if (password.length < 8) return sendHtml(res, 400, setupPasswordPage("Password must be at least 8 characters"));
        if (password !== confirm) return sendHtml(res, 400, setupPasswordPage("Passwords do not match"));
        setInitialPassword(password);
        res.writeHead(303, noStoreHeaders({ "Set-Cookie": `wg_captive_admin=${makeSessionToken()}; HttpOnly; SameSite=Lax; Path=/`, Location: "/" }));
        return res.end();
      }
      if (!verifyPassword(password, passwordHash())) return sendHtml(res, 401, loginPage("Wrong password"));
      res.writeHead(303, noStoreHeaders({ "Set-Cookie": `wg_captive_admin=${makeSessionToken()}; HttpOnly; SameSite=Lax; Path=/`, Location: "/" }));
      return res.end();
    }
    if (!isAuthenticated(req)) return redirect(res, "/login");
    if (req.method === "GET" && req.url === "/") return sendHtml(res, 200, appPage());
    return sendHtml(res, 404, "Not found");
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: error.message, stderr: error.stderr ? String(error.stderr) : undefined });
  }
}

function nextScheduledExpiryCheck(config, now = new Date()) {
  const times = scheduleTimes(config.EXPIRY_CHECK_TIMES, "00:10,12:10");
  if (!times.length) return null;
  let next = null;
  for (const item of times) {
    const [hour, minute] = item.split(":").map(Number);
    const candidate = new Date(now.getTime());
    candidate.setHours(hour, minute, 0, 0);
    if (candidate <= now) candidate.setDate(candidate.getDate() + 1);
    if (!next || candidate < next) next = candidate;
  }
  return next;
}

function scheduleExpiryCheckLoop() {
  if (expiryCheckTimer) {
    clearTimeout(expiryCheckTimer);
    expiryCheckTimer = null;
  }
  const config = loadConfig();
  if (config.EXPIRY_CHECK_ENABLED === "0") return;
  const next = nextScheduledExpiryCheck(config);
  if (!next) return;
  const delay = Math.max(1000, next.getTime() - Date.now());
  expiryCheckTimer = setTimeout(async () => {
    try {
      const result = await runExpiryCheck(loadConfig());
      if (result.newly_expired.length) console.log(`expiry check: marked ${result.newly_expired.length} client(s) expired`);
    } catch (error) {
      console.error("expiry check failed", error.message);
    } finally {
      scheduleExpiryCheckLoop();
    }
  }, delay);
  expiryCheckTimer.unref?.();
}
function normalizeRemoteIp(value) {
  let ip = String(value || "").trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") ip = "127.0.0.1";
  return ip;
}

function portalBaseUrl(config) {
  const raw = String(config.PORTAL_URL || "").trim();
  if (!raw) return "";
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

function captiveRedirectLocation(req) {
  const config = loadConfig();
  const base = portalBaseUrl(config);
  if (!base) return "";
  const ip = normalizeRemoteIp(req.socket.remoteAddress);
  if (!isValidIp(ip)) return base;
  const created = dbCreateRedirectToken(config, ip);
  const target = new URL(base);
  target.searchParams.set("node", config.SERVER_NAME || os.hostname());
  target.searchParams.set("token", created.token);
  return target.toString();
}

function handleCaptiveRedirect(req, res) {
  try {
    const location = captiveRedirectLocation(req);
    if (!location) {
      res.writeHead(503, noStoreHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
      return res.end("Portal URL is not configured");
    }
    res.writeHead(302, noStoreHeaders({ Location: location, "Content-Type": "text/plain; charset=utf-8" }));
    return res.end(`Redirecting to ${location}\n`);
  } catch (error) {
    console.error("captive redirect failed", error);
    res.writeHead(302, noStoreHeaders({ Location: portalBaseUrl(loadConfig()) || "/", "Content-Type": "text/plain; charset=utf-8" }));
    return res.end("Redirecting\n");
  }
}

function scheduleRedirectTokenCleanupLoop() {
  if (redirectTokenCleanupTimer) {
    clearTimeout(redirectTokenCleanupTimer);
    redirectTokenCleanupTimer = null;
  }
  const config = loadConfig();
  const next = nextScheduleFromTimes(config.REDIRECT_TOKEN_CLEANUP_TIMES || "03:20,15:20");
  if (!next) return;
  const delay = Math.max(1000, next.getTime() - Date.now());
  redirectTokenCleanupTimer = setTimeout(() => {
    try {
      const result = dbDeleteExpiredRedirectTokens(loadConfig());
      if (result.deleted) console.log(`redirect token cleanup: deleted ${result.deleted} expired token(s)`);
    } catch (error) {
      console.error("redirect token cleanup failed", error.message);
    } finally {
      scheduleRedirectTokenCleanupLoop();
    }
  }, delay);
  redirectTokenCleanupTimer.unref?.();
}

function nextScheduleFromTimes(timesValue, now = new Date()) {
  const times = scheduleTimes(timesValue, "");
  if (!times.length) return null;
  let next = null;
  for (const item of times) {
    const [hour, minute] = item.split(":").map(Number);
    const candidate = new Date(now.getTime());
    candidate.setHours(hour, minute, 0, 0);
    if (candidate <= now) candidate.setDate(candidate.getDate() + 1);
    if (!next || candidate < next) next = candidate;
  }
  return next;
}
function tickAutoBackup() {
  const config = loadConfig();
  if (config.AUTO_BACKUP_ENABLED !== "1") return;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const times = String(config.AUTO_BACKUP_TIMES || "").split(",").map((item) => item.trim()).filter(Boolean);
  const key = `${now.toISOString().slice(0, 10)} ${hhmm}`;
  if (!times.includes(hhmm) || lastAutoBackupKey === key) return;
  lastAutoBackupKey = key;
  createBackup(config, true).then((result) => { if (!result.telegram.ok && !result.telegram.skipped) console.error("auto backup saved locally; delivery failed"); }).catch((error) => console.error("auto backup failed", error.message));
}

if (process.env.CAPTIVE_REDIRECT_ONLY === "1") {
  http.createServer(handleCaptiveRedirect).listen(CAPTIVE_REDIRECT_PORT, CAPTIVE_REDIRECT_HOST, () => {
    console.log(`wg-captive-redirect listening on http://${CAPTIVE_REDIRECT_HOST}:${CAPTIVE_REDIRECT_PORT}`);
  });
} else {
  http.createServer(handle).listen(PORT, HOST, () => {
    console.log(`wg-captive-admin listening on http://${HOST}:${PORT}`);
    setInterval(tickAutoBackup, 30000).unref();
    scheduleExpiryCheckLoop();
    scheduleRedirectTokenCleanupLoop();
  });
}





