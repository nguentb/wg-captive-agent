#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const dns = require("node:dns").promises;
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");

function parseEnv(text) {
  const result = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
}

function subnet(value) {
  const match = /^(10|172|192)\.(\d{1,3})\.(\d{1,3})\.x$/.exec(value || "");
  if (!match || match.slice(1).some(n => Number(n) > 255) ||
      (match[1] === "172" && (+match[2] < 16 || +match[2] > 31)) ||
      (match[1] === "192" && match[2] !== "168") ||
      match.slice(1).some(n => n.length > 1 && n.startsWith("0"))) throw new Error("VPN address must be a private /24 template, e.g. 10.8.0.x");
  return value.replace(/\.x$/, ".0/24");
}

function validateStack(env) {
  if (!/^[1-9][0-9]{0,4}$/.test(env.PORT || "51821") || +(env.PORT || "51821") > 65535) throw new Error("Invalid internal panel port");
  if (!/^[a-z]{2,3}(-[A-Za-z]+)?$/.test(env.LANG || "en")) throw new Error("Invalid panel language");
  if (!/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(env.DOMAIN || "") ||
      !env.DOMAIN.includes(".") || env.DOMAIN.includes("..") || net.isIP(env.DOMAIN)) throw new Error("Set a real DNS domain for webfake/SSL");
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(env.ACME_EMAIL || "")) throw new Error("Invalid SSL email");
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(env.WG_HOST || "")) throw new Error("Invalid WG endpoint host");
  if (!/^[1-9][0-9]{0,4}$/.test(env.WG_PORT || "") || +env.WG_PORT > 65535) throw new Error("WG port must be 1..65535 without leading zeros");
  if (!/^\$2[aby]\$(0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/.test(env.PASSWORD_HASH || "")) throw new Error("Invalid panel password hash");
  if (!(env.WG_DEFAULT_DNS || "").split(",").every(value => net.isIP(value.trim()))) throw new Error("Invalid client DNS IP");
  return subnet(env.WG_DEFAULT_ADDRESS);
}

function ipv4Number(ip) { return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0); }
function checkRoutes(routes, cidr) {
  const start = ipv4Number(cidr.split("/")[0]), end = start + 255;
  for (const route of routes) {
    if (!route.dst || route.dst === "default") continue;
    const [ip, prefix = "32"] = route.dst.split("/");
    if (net.isIP(ip) !== 4 || !/^\d+$/.test(prefix) || +prefix > 32) throw new Error("Invalid host route");
    const size = 2 ** (32 - Number(prefix));
    const otherStart = Math.floor(ipv4Number(ip) / size) * size;
    if (start <= otherStart + size - 1 && end >= otherStart) throw new Error(`VPN subnet overlaps host route: ${route.dst}`);
  }
}

function checkPanelBindings(bindings, port = "51821") {
  const panel=bindings?.[`${port}/tcp`];
  if(!Array.isArray(panel)||panel.length!==1||panel[0].HostIp!=="127.0.0.1"||panel[0].HostPort!=="51825") {
    throw new Error("Existing WG panel must bind 127.0.0.1:51825 for Caddy HTTPS on 51821. Migrate/recreate that container explicitly while keeping its WireGuard volume; the installer will not interrupt it automatically.");
  }
}

async function configureAgent(env, configFile = "/etc/wg-captive-agent.env") {
  const text = fs.readFileSync(configFile, "utf8"), current = parseEnv(text);
  const db = new DatabaseSync(current.STATE_DB || "/etc/wg-captive-agent.db");
  try {
    const hasNode = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_config'").get();
    const nodeConfig = hasNode ? Object.fromEntries(db.prepare("SELECT key,value FROM node_config").all().map(row => [row.key, row.value])) : {};
    const desiredSubnet = subnet(env.WG_DEFAULT_ADDRESS);
    const container = env.CAPTIVE_WG_CONTAINER || "wg-easy";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) throw new Error("Invalid WG container name");
    const patch = { WG_EASY_CONTAINER: container, WG_EASY_CONTAINER_JSON: "/etc/wireguard/wg0.json", WG_EASY_CONTAINER_CONF: "/etc/wireguard/wg0.conf",
      RELAY_CLIENT_SUBNET: desiredSubnet, DOCKER_DNS_IP: env.CAPTIVE_DOCKER_GATEWAY,
      RELAY_AWG_ENABLED: String(nodeConfig.RELAY_AWG_ENABLED ?? current.RELAY_AWG_ENABLED ?? "0") };
    if (!/^[01]$/.test(patch.RELAY_AWG_ENABLED)) throw new Error("Invalid existing AWG capability flag");
    if (net.isIP(patch.DOCKER_DNS_IP) !== 4) throw new Error("Cannot determine WireGuard Docker gateway");
    const portal = env.CAPTIVE_PORTAL_URL?.trim() || nodeConfig.PORTAL_URL || current.PORTAL_URL;
    if (!portal) throw new Error("Captive portal URL is required; existing services/configuration were not changed by this configuration step");
    const url = new URL(portal);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid captive portal URL");
    if (url.hostname === "portal.example.com") throw new Error("Enter your real captive portal URL, not the example value");
    const address = net.isIP(url.hostname) === 4 ? url.hostname : (await dns.lookup(url.hostname, { family: 4 })).address;
    patch.PORTAL_URL = portal; patch.PORTAL_IP = address;
    patch.SERVER_NAME = nodeConfig.SERVER_NAME || current.SERVER_NAME || os.hostname();
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(patch.SERVER_NAME)) throw new Error("Invalid existing server name");
    const hasRelay = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='relay_config'").get();
    if (hasRelay) {
      const relay = db.prepare("SELECT client_subnet FROM relay_config WHERE id=1").get();
      if (relay?.client_subnet && relay.client_subnet !== desiredSubnet) throw new Error("Existing relay subnet differs; migrate the relay configuration explicitly before using this full installer");
    }
    const encode = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
    const lines = text.split(/\r?\n/).filter(line => !Object.keys(patch).some(key => line.startsWith(key + "=")));
    for (const [key, value] of Object.entries(patch)) lines.push(`${key}=${encode(value)}`);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("CREATE TABLE IF NOT EXISTS node_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      // Match the agent's legacy base schema; its normal migrations add protocol fields.
      db.exec("CREATE TABLE IF NOT EXISTS relay_config(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,exit_if TEXT NOT NULL DEFAULT 'wg-exit',client_subnet TEXT NOT NULL DEFAULT '10.8.0.0/24',route_table INTEGER NOT NULL DEFAULT 200,exit_conf_path TEXT NOT NULL DEFAULT '/etc/wg-captive-relay-exit.conf',exit_conf TEXT,imported_at TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      db.prepare("INSERT OR IGNORE INTO relay_config(id,client_subnet) VALUES(1,?)").run(desiredSubnet);
      const set = db.prepare("INSERT INTO node_config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP");
      for (const key of ["PORTAL_URL", "PORTAL_IP", "SERVER_NAME", "RELAY_AWG_ENABLED"]) set.run(key, patch[key]);
      const temporary = `${configFile}.stack-${process.pid}.tmp`;
      try {
        fs.writeFileSync(temporary, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, configFile);
      } finally { fs.rmSync(temporary, { force: true }); }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return patch;
  } finally { db.close(); }
}

if (require.main === module) {
  const action = process.argv[2];
  Promise.resolve().then(async () => {
    if (action === "validate") validateStack(process.env);
    else if (action === "routes") {
      let input = ""; for await (const chunk of process.stdin) input += chunk;
      checkRoutes(JSON.parse(input), subnet(process.env.WG_DEFAULT_ADDRESS));
    } else if (action === "panel-bindings") {
      let input="";for await(const chunk of process.stdin)input+=chunk;
      checkPanelBindings(JSON.parse(input), process.env.PORT || "51821");
    } else if (action === "agent") await configureAgent(process.env);
    else throw new Error("Usage: configure-relay-stack.js validate|routes|panel-bindings|agent");
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { parseEnv, subnet, validateStack, checkRoutes, checkPanelBindings, configureAgent };
