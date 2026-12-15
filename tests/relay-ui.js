"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { adminFixture } = require("./relay.test");
const { awg } = require("./amneziawg.test");
const preview = process.argv.includes("--preview");

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "captive-relay-ui-"));
  const { api } = adminFixture(directory);
  await api.importRelayConf(api.loadConfig(), awg, "amneziawg");
  let relay = api.relayStatus(api.loadConfig());
  const profiles = JSON.parse(JSON.stringify(relay.profiles));
  const errors = [];
  let watchdogHealth = null;
  let healthRequests = 0;
  let auditRequests = 0;
  let blockEnabled = preview;
  let historyData = null;
  let awgAvailable = preview;
  const health = () => watchdogHealth && relay.tunnel_up ? { ...watchdogHealth, protocol: relay.protocol } : { protocol: relay.protocol, available: false, enabled: false };
  const history = () => historyData?.protocol === relay.protocol ? historyData : { protocol: relay.protocol, available: false, supported: relay.protocol !== 'reality' };
  const snapshot = () => ({ ...relay, available_protocols: awgAvailable ? ['wireguard','amneziawg','reality'] : ['wireguard','reality'], runtime: api.relayRuntime(relay.status), health: health(), history: history() });
  if (preview) {
    const now = Math.floor(Date.now() / 1000);
    relay.tunnel_up = relay.tunnel_running = relay.route_enabled = true;
    relay.status = "relay_protocol: wireguard\nrelay_exit_if: wg-exit\nrelay_client_subnet: 10.8.0.0/24\ntunnel: UP\nroute: ENABLED\n  endpoint: 203.0.113.9:51820\n  latest handshake: 12 seconds ago\n  transfer: 3 MiB received, 1 MiB sent\n";
    watchdogHealth = { available: true, enabled: true, state: "healthy_retry", failures: 0, reconnects: 2, last_check: now, last_restart: now - 20, stale: false };
    historyData = { protocol: 'wireguard', available: true, tracking_since: now - 3 * 86400, last_seen: now, observed_at: now, outages: 3, auto_recovered: 2, ongoing: 0, downtime_seconds: 201, recent: [
      { id: 3, started_at: now - 1800, closed_at: now - 1720, outcome: 'auto_recovered', attempts: 2 },
      { id: 2, started_at: now - 7200, closed_at: now - 7140, outcome: 'interrupted', attempts: 1 },
      { id: 1, started_at: now - 12000, closed_at: now - 11939, outcome: 'auto_recovered', attempts: 4 }
    ] };
  }
  const server = http.createServer(async (req, res) => {
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html");
      const html = api.appPage();
      const tab = process.env.RELAY_PREVIEW_TAB === 'settings' ? 'settings' : 'relay';
      return res.end(preview ? html.replace("</body>", `<script>document.querySelector('[data-tab="${tab}"]').click()</script></body>`) : html);
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/state") return res.end(JSON.stringify({ config: preview ? {SERVER_NAME:'relay-01',SERVER_PUBLIC_IP:'203.0.113.25',PORTAL_URL:'https://portal.example.com',RELAY_CLIENT_SUBNET:'10.8.0.0/24',BACKUP_DELIVERY:'portal',BACKUP_PORTAL_TOKEN_SET:true,TELEGRAM_BACKUP_ENABLED:'1',AUTO_BACKUP_ENABLED:'1',AUTO_BACKUP_TIMES:'02:01',BLOCKED_DEST_ENABLED:'1',BLOCKED_DEST_IPS:'203.0.113.10\n198.51.100.0/24'} : {}, clients: [], relay: snapshot() }));
    if (req.url === "/api/v1/settings") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const config = JSON.parse(text);
      blockEnabled = config.BLOCKED_DEST_ENABLED === "1";
      if (!preview) {
      assert.equal(config.BLOCKED_DEST_IPS, "203.0.113.10");
      assert.equal(config.BLOCKED_DEST_ENABLED, "0");
      assert.equal(config.BACKUP_DELIVERY, "portal");
      assert.equal(config.BACKUP_PORTAL_TOKEN, "node-api-token-123456");
      assert.equal(config.SERVER_NAME, "relay-review");
      assert.equal(config.SERVER_PUBLIC_IP, "203.0.113.25");
      assert.equal(config.AUTO_BACKUP_ENABLED, "1");
      assert.equal(config.AUTO_BACKUP_TIMES, "02:01,14:00");
      assert.equal(config.TELEGRAM_BACKUP_ENABLED, "1");
      assert.equal(config.BLOCK_DNS, "1");
      assert.equal(config.BLOCK_DOT, "0");
      }
      delete config.BACKUP_PORTAL_TOKEN;
      config.BACKUP_PORTAL_TOKEN_SET = true;
      return res.end(JSON.stringify({ ok: true, config, result: { ok: true } }));
    }
    if (req.url.startsWith('/api/v1/blocked-access')) {
      auditRequests++;
      const url = new URL(req.url, 'http://localhost'), q = url.searchParams.get('q'), before = url.searchParams.get('before');
      const now = Math.floor(Date.now() / 1000);
      let records = before === '2' ? [{id:1,client_name:'Older user',source_ip:'10.8.0.4',destination_ip:'203.0.113.10',protocol:1,destination_port:null,recorded_at:now-3600}] : [
        {id:3,client_name:'Alice',source_ip:'10.8.0.2',destination_ip:'203.0.113.10',protocol:6,destination_port:443,recorded_at:now-20},
        {id:2,client_name:preview?'Bob':'<img src=x onerror=alert(1)>',source_ip:'10.8.0.3',destination_ip:'198.51.100.12',protocol:17,destination_port:53,recorded_at:now-60}
      ];
      if (q) records = records.filter(item => item.client_name.includes(q));
      return res.end(JSON.stringify({ok:true,records,next:q||before==='2'?null:2,enabled:blockEnabled,collector:{phase:'active',dropped:0}}));
    }
    if (req.url === "/api/v1/relay") return res.end(JSON.stringify({ config: {}, relay: snapshot() }));
    if (req.url === "/api/v1/relay/health") { healthRequests++; return res.end(JSON.stringify({ ok: true, health: health(), history: history() })); }
    if (req.url.endsWith("/logs")) return res.end(JSON.stringify({ ok: true, logs: "Fixture runtime log line" }));
    if (req.url === "/api/v1/relay/reality/profile") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      const saved = await api.importRelayConf(api.loadConfig(), body.link || JSON.stringify(body.profile), "reality");
      profiles.reality = saved.profiles.reality;
      relay.profiles = profiles;
      return res.end(JSON.stringify({ ok: true, relay: snapshot() }));
    }
    if (req.url === "/api/v1/relay/action") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      if (body.action === "relay-reality-test") {
        return res.end(JSON.stringify({ config: {}, relay: { ...relay, last_result: { stdout: "ip=203.0.113.9\n" } } }));
      }
      if (body.action === "relay-select") {
        assert.equal(relay.tunnel_up, false);
        assert.equal(relay.route_enabled, false);
        relay = { ...profiles[body.protocol], profiles, tunnel_up: false, route_enabled: false, status: "tunnel: DOWN\nroute: DISABLED" };
      } else if (body.action === "relay-enable") {
        relay.tunnel_up = relay.route_enabled = true;
        relay.status = "tunnel: UP\nroute: ENABLED";
      } else if (body.action === "relay-disable") {
        relay.tunnel_up = relay.route_enabled = false;
        relay.status = "tunnel: DOWN\nroute: DISABLED";
      } else if (["relay-tunnel-up", "relay-restart"].includes(body.action)) {
        relay.tunnel_up = true;
      } else if (body.action === "relay-tunnel-down") {
        relay.tunnel_up = relay.route_enabled = false;
      } else if (body.action === "relay-on") {
        relay.tunnel_up = relay.route_enabled = true;
      } else if (body.action === "relay-off") {
        relay.route_enabled = false;
      } else if (body.action === "relay-delete-config") {
        relay.imported = profiles[relay.protocol].imported = false;
        relay.exit_config = profiles[relay.protocol].exit_config = "";
      }
      relay.tunnel_running = relay.tunnel_up;
      relay.status = `relay_protocol: ${relay.protocol}\ntunnel: ${relay.tunnel_up ? "UP" : "DOWN"}\nroute: ${relay.route_enabled ? "ENABLED" : "DISABLED"}`;
      return res.end(JSON.stringify({ config: {}, relay: snapshot() }));
    }
    res.end("{}");
  });
  let browser;
  try {
    await new Promise((resolve) => server.listen(preview ? Number(process.env.RELAY_PREVIEW_PORT || 0) : 0, "127.0.0.1", resolve));
    if (preview) {
      console.log(`Relay preview: http://127.0.0.1:${server.address().port}`);
      await new Promise((resolve) => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); });
      return;
    }
    const { chromium } = require("playwright");
    browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByRole("button", { name: "Relay", exact: true }).click();
    await page.waitForFunction(()=>document.querySelector('#relayProfileTitle').textContent.length>0);
    assert.equal(await page.locator('[data-relay-protocol="amneziawg"]').isVisible(),false);
    assert.equal(await page.getByRole('tab').count(),2);
    await page.screenshot({path:path.resolve('.artifacts/relay-without-awg.png'),fullPage:true,animations:'disabled'});
    awgAvailable=true;
    await page.getByRole("button", { name: "Relay", exact: true }).click();
    await page.waitForFunction(()=>!document.querySelector('[data-relay-protocol="amneziawg"]').hidden);
    await page.getByRole("tab", { name: "AmneziaWG UDP" }).click();
    await page.getByRole("button", { name: "Use this tunnel" }).click();
    await page.waitForFunction(() => document.querySelector("#relaySelectBtn").textContent === "Selected");
    assert.equal(await page.locator("#relayTunnelLabel").textContent(), "awg-exit / UDP");
    assert.equal(await page.locator("#relayLogsBtn").textContent(), "AmneziaWG logs");
    assert.equal(await page.locator("#relayImportBtn").textContent(), "Import .conf");
    await page.locator("label:has(#RELAY_MASTER)").click();
    await page.waitForFunction(() => document.querySelector("#RELAY_ROUTE").checked);
    await page.getByRole("tab", { name: "WireGuard UDP" }).click();
    assert.equal(await page.locator("#relaySelectBtn").isDisabled(), true);
    await page.locator("label:has(#RELAY_MASTER)").click();
    await page.waitForFunction(() => !document.querySelector("#relaySelectBtn").disabled);
    assert.equal(await page.getByRole("tab", { name: "OpenVPN TCP" }).count(), 0);
    await page.getByRole("button", { name: "Use this tunnel" }).click();
    await page.waitForFunction(() => document.querySelector("#relaySelectBtn").textContent === "Selected");
    assert.equal(await page.locator("#relayImportBtn").textContent(), "Import .conf");
    relay.tunnel_up = false;
    relay.tunnel_running = true;
    relay.route_enabled = false;
    await page.locator("#relayRefreshBtn").click();
    await page.waitForFunction(() => document.querySelector("#relayActiveLabel").textContent.includes("Connecting / reconnecting"));
    relay.tunnel_running = false;
    await page.locator("#relayRefreshBtn").click();
    await page.waitForFunction(() => document.querySelector("#relayActiveLabel").textContent.includes("Stopped"));
    await page.getByRole("tab", { name: "AmneziaWG UDP" }).click();
    await page.getByRole("button", { name: "Use this tunnel" }).click();
    await page.waitForFunction(() => document.querySelector("#relaySelectBtn").textContent === "Selected");
    fs.mkdirSync(path.resolve(".artifacts"), { recursive: true });
    await page.screenshot({ path: path.resolve(".artifacts/relay-desktop.png"), fullPage: true, animations: "disabled" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.querySelector(".app-shell").classList.add("sidebar-collapsed"));
    await page.screenshot({ path: path.resolve(".artifacts/relay-mobile.png"), fullPage: true, animations: "disabled" });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 1440, height: 1000 });

    // The active status updates on every recovery without a Refresh click.
    await page.getByRole("tab", { name: "WireGuard UDP" }).click();
    await page.getByRole("button", { name: "Use this tunnel" }).click();
    await page.waitForFunction(() => document.querySelector("#relaySelectBtn").textContent === "Selected");
    relay.tunnel_up = relay.tunnel_running = relay.route_enabled = true;
    relay.status = "relay_protocol: wireguard\nrelay_exit_if: wg-exit\nrelay_client_subnet: 10.8.0.0/24\ntunnel: UP\nroute: ENABLED\n  endpoint: 203.0.113.9:51820\n  latest handshake: 12 seconds ago\n  transfer: 3 MiB received, 1 MiB sent\n";
    const checked = Math.floor(Date.now() / 1000);
    watchdogHealth = { protocol: "wireguard", available: true, enabled: true, state: "healthy_probe", failures: 0, reconnects: 0, last_check: checked, last_restart: 0, stale: false };
    historyData = { protocol: 'wireguard', available: true, tracking_since: checked - 86400, last_seen: checked, observed_at: checked, outages: 1, auto_recovered: 0, ongoing: 1, downtime_seconds: 20, recent: [
      { id: 1, started_at: checked - 20, closed_at: null, outcome: 'open', attempts: 0 }
    ] };
    await page.locator("#relayRefreshBtn").click();
    await page.waitForFunction(() => document.querySelector("#relayHealthCard").textContent.includes("Connection verified"));
    assert.equal(await page.locator("#relayStatusDetails").evaluate(el => el.open), false);
    assert.equal(await page.locator("#relayHealthCard time").count(), 1);
    assert.equal((await page.locator("#relayHealthCard").textContent()).includes(String(checked)), false);
    assert.equal(await page.locator('#relayHistorySummary dt:has-text("Confirmed outages") + dd').textContent(), '1');
    await page.locator('#relayHistoryDetails summary').click();
    await page.locator("#relayStatusDetails summary").click();
    watchdogHealth = { ...watchdogHealth, state: "reconnecting", failures: 3, reconnects: 1, last_restart: checked + 1 };
    await page.waitForFunction(() => document.querySelector("#relayHealthCard strong").textContent === "Reconnecting");
    assert.equal(await page.locator("#relayStatusDetails").evaluate(el => el.open), true);
    watchdogHealth = { ...watchdogHealth, state: "checking", reconnects: 2, last_restart: checked + 6 };
    await page.waitForFunction(() => document.querySelector("#relayHealthCard").textContent.includes("Checking connection") && [...document.querySelectorAll("#relayHealthCard dt")].some(dt => dt.textContent === "Recovery attempts" && dt.nextElementSibling.textContent === "2"));
    watchdogHealth = { ...watchdogHealth, state: "healthy_retry", failures: 0 };
    historyData = { ...historyData, auto_recovered: 1, ongoing: 0, recent: [
      { ...historyData.recent[0], closed_at: checked + 6, outcome: 'auto_recovered', attempts: 2 }
    ] };
    await page.waitForFunction(() => document.querySelector("#relayHealthCard").textContent.includes("Connection restored"));
    await page.waitForFunction(() => document.querySelector('#relayHistorySummary').textContent.includes('Auto-recovered') && [...document.querySelectorAll('#relayHistorySummary dt')].some(dt => dt.textContent === 'Auto-recovered' && dt.nextElementSibling.textContent === '1'));
    assert.equal(await page.locator('#relayHistoryDetails').evaluate(el => el.open), true);
    assert.ok((await page.locator('#relayHistoryEvents').textContent()).includes('Auto-recovered'));
    await page.locator("#relayStatusDetails summary").click();
    await page.locator("#relayRuntimeCard").screenshot({ path: path.resolve(".artifacts/relay-status-desktop.png") });
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: path.resolve(".artifacts/relay-status-mobile-" + width + ".png"), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });

    watchdogHealth = { ...watchdogHealth, stale: true };
    await page.waitForFunction(() => document.querySelector("#relayHealthCard").textContent.includes("Checks overdue"));
    watchdogHealth = { ...watchdogHealth, stale: false };
    await page.route("**/api/v1/relay/health", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: "Temporary test failure" }) }));
    await page.waitForFunction(() => document.querySelector("#relayHealthCard").textContent.includes("Updates unavailable"));
    await page.unroute("**/api/v1/relay/health");
    await page.waitForFunction(() => document.querySelector("#relayHealthCard").textContent.includes("Connection restored"));

    // A stale in-flight poll must not undo a manual stop.
    let held;
    await page.route("**/api/v1/relay/health", async route => { held = route; });
    for (let n = 0; n < 60 && !held; n++) await page.waitForTimeout(100);
    assert.ok(held);
    const stale = { ...watchdogHealth };
    await page.locator("label:has(#RELAY_MASTER)").click();
    await page.waitForFunction(() => !document.querySelector("#RELAY_TUNNEL").checked);
    await held.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, health: stale }) });
    await page.unroute("**/api/v1/relay/health");
    await page.waitForTimeout(150);
    assert.equal((await page.locator("#relayHealthCard").textContent()).includes("Connection restored"), false);
    assert.equal(await page.locator("#RELAY_TUNNEL").isChecked(), false);

    await page.getByRole("tab", { name: "AmneziaWG UDP" }).click();
    await page.getByRole("button", { name: "Use this tunnel" }).click();
    await page.waitForFunction(() => document.querySelector("#relaySelectBtn").textContent === "Selected");
    await page.locator("#relayLogsBtn").click();
    await page.waitForFunction(() => document.querySelector("#relayRuntimeLogs").textContent.includes("Fixture runtime"));
    await page.waitForTimeout(2200);
    assert.equal(await page.locator("#relayLogsDetails").evaluate(el => el.open), true);
    assert.ok((await page.locator("#relayRuntimeLogs").textContent()).includes("Fixture runtime"));
    await page.evaluate(() => document.querySelector('[data-tab="settings"]').click());
    assert.equal(await page.locator('#blockedAuditDetails').evaluate(el=>el.open), false);
    assert.equal(await page.locator('#blockedAuditQuery').isVisible(), false);
    assert.equal(auditRequests, 0);
    await page.locator('#blockedAuditDetails summary').click();
    await page.waitForFunction(() => document.querySelector('#blockedAuditRows').textContent.includes('Alice'));
    await page.locator('#blockedAuditDetails summary').click();
    const requestsWhenCollapsed = auditRequests;
    await page.waitForTimeout(10200);
    assert.equal(auditRequests, requestsWhenCollapsed);
    await page.locator('#blockedAuditDetails summary').click();
    assert.equal(await page.locator('#blockedAuditRows img').count(), 0);
    await page.locator('#blockedAuditQuery').fill('Alice');
    await page.locator('#blockedAuditFilter button').click();
    await page.waitForFunction(() => document.querySelectorAll('#blockedAuditRows tr').length===1);
    await page.locator('#blockedAuditQuery').fill('');
    await page.locator('#blockedAuditFilter button').click();
    await page.waitForFunction(() => document.querySelectorAll('#blockedAuditRows tr').length===2);
    await page.locator('#blockedAuditOlder').click();
    await page.waitForFunction(() => document.querySelector('#blockedAuditRows').textContent.includes('Older user'));
    await page.locator('#blockedAuditNewer').click();
    await page.waitForFunction(() => document.querySelector('#blockedAuditRows').textContent.includes('Alice'));
    await page.waitForTimeout(200);
    const requestsBefore = healthRequests;
    await page.waitForTimeout(2200);
    assert.equal(healthRequests, requestsBefore);
    await page.evaluate(() => document.querySelector('[data-tab="relay"]').click());

    await page.getByRole("tab", { name: "Xray REALITY" }).click();
    assert.equal(await page.locator("#relayFilePanel").isVisible(), false);
    await page.getByLabel("VLESS link", { exact: true }).fill("vless://01381da5-93c4-424b-92c0-5093d70e07bc@exit.example.com:8443?security=reality&flow=xtls-rprx-vision&sni=www.example.com&pbk=" + Buffer.alloc(32,9).toString("base64url") + "&sid=1234");
    await page.getByRole("button", { name: "Save profile" }).click();
    await page.waitForFunction(() => document.querySelector("#realitySummary").textContent.includes("exit.example.com"));
    assert.equal(await page.locator("#realityForm input[name=link]").inputValue(), "");
    await page.getByRole("button", { name: "Use this tunnel" }).click();
    await page.waitForFunction(() => document.querySelector("#relaySelectBtn").textContent === "Selected");
    await page.screenshot({ path: path.resolve(".artifacts/reality-desktop.png"), fullPage: true, animations: "disabled" });
    await page.getByRole("button", { name: "Edit profile" }).click();
    assert.equal(await page.getByLabel("VLESS link", { exact: true }).isVisible(), true);
    assert.equal(await page.getByLabel("VLESS link", { exact: true }).inputValue(), "");
    await page.getByRole("button", { name: "Cancel edit" }).click();
    await page.locator("label:has(#RELAY_TUNNEL)").click();
    await page.getByRole("button", { name: "Test TCP egress" }).click();
    await page.waitForFunction(() => document.querySelector("#realityTestResult").textContent.includes("203.0.113.9"));
    assert.equal(await page.locator("#realitySave").isDisabled(), true);
    assert.equal(await page.locator("#RELAY_ROUTE").isChecked(), false);
    for (const width of [390,320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(() => scrollTo(0,0));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: path.resolve(".artifacts/reality-mobile-"+width+".png"), fullPage: true, animations: "disabled" });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => document.querySelector('[data-tab="settings"]').click());
    assert.equal(await page.locator("#BACKUP_DELIVERY").inputValue(), "direct");
    await page.locator("#BACKUP_DELIVERY").selectOption("portal");
    assert.equal(await page.locator("#TELEGRAM_BOT_TOKEN").isVisible(), false);
    assert.equal(await page.locator("#BACKUP_PORTAL_TOKEN").isVisible(), true);
    await page.locator("#BACKUP_PORTAL_TOKEN").fill("node-api-token-123456");
    await page.locator('#SERVER_NAME').fill('relay-review');
    await page.locator('#SERVER_PUBLIC_IP').fill('203.0.113.25');
    await page.locator('#AUTO_BACKUP_ENABLED').check();
    await page.locator('#AUTO_BACKUP_TIMES').fill('02:01,14:00');
    await page.locator('#BLOCK_DNS').check();
    const blockToggle = page.locator("#BLOCKED_DEST_ENABLED");
    const blockList = page.locator("#BLOCKED_DEST_IPS");
    assert(await blockList.isDisabled());
    await blockToggle.check();
    await blockList.fill("203.0.113.10");
    await blockToggle.uncheck();
    assert.equal(await page.locator('#settingsSaveState').textContent(), 'Unsaved changes');
    assert.equal(await page.locator('#settingsBlockCount').textContent(), '1 entry / Off');
    await page.route('**/api/v1/settings', route => route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Temporary failure'})}));
    await page.getByRole('button', {name:'Save settings'}).click();
    await page.waitForFunction(()=>document.querySelector('#settingsSaveState').textContent==='Save failed');
    assert.equal(await page.locator('#BACKUP_PORTAL_TOKEN').inputValue(), 'node-api-token-123456');
    assert.equal(await page.locator('#settingsFields').isDisabled(), false);
    await page.unroute('**/api/v1/settings');
    await page.getByRole("button", { name: "Save settings" }).click();
    await page.waitForFunction(() => document.querySelector("#toast").textContent === "Settings saved");
    assert(await blockList.isDisabled());
    assert.equal(await blockList.inputValue(), "203.0.113.10");
    assert.equal(await page.locator("#BACKUP_PORTAL_TOKEN").inputValue(), "");
    assert.equal(await page.locator("#BACKUP_DELIVERY").inputValue(), "portal");
    assert.equal(await page.locator('#AUTO_BACKUP_TIMES').inputValue(), '02:01,14:00');
    assert.equal(await page.locator('#settingsBackupSummary').textContent(), 'Portal / 02:01,14:00');
    assert.equal(await page.locator('#settingsSaveState').textContent(), 'Saved just now');
    assert.equal(await page.locator('#settingsTokens').evaluate(el=>el.open), false);
    assert.equal(await page.locator('#settingsTokenCount').textContent(), '0');
    await page.locator('#settingsTokens summary').click();
    assert.equal(await page.locator('#apiTokenName').isVisible(), true);
    await page.route('**/api/v1/tokens', route => route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,tokens:[{id:'test-token',name:'Monitoring',prefix:'wgc_test',created_at:'2026-12-12'}]})}));
    await page.locator('#apiTokenName').fill('Monitoring');
    await page.getByRole('button',{name:'Add token',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#settingsTokenCount').textContent==='1');
    await page.route('**/api/v1/tokens/test-token', route=>route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,tokens:[]})}));
    page.once('dialog',dialog=>dialog.accept());
    await page.locator('.api-token-delete').click();
    await page.waitForFunction(()=>document.querySelector('#settingsTokenCount').textContent==='0');
    await page.locator('#settingsTokens summary').click();
    await page.route('**/api/v1/backup',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Backup unavailable'})}));
    await page.locator('#backupBtn').click();
    await page.waitForFunction(()=>document.querySelector('#toast').textContent==='Backup unavailable');
    assert.equal(await page.locator('#backupBtn').isDisabled(),false);
    await page.locator('#restoreFile').setInputFiles({name:'backup.tar.gz',mimeType:'application/gzip',buffer:Buffer.from('test archive')});
    await page.route('**/api/v1/restore',route=>route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'Invalid backup archive'})}));
    await page.locator('#restoreForm button').click();
    await page.waitForFunction(()=>document.querySelector('#toast').textContent==='Invalid backup archive');
    assert.equal(await page.locator('#restoreForm button').isDisabled(),false);
    await page.locator('#restoreFile').setInputFiles([]);
    await page.screenshot({ path: path.resolve(".artifacts/backup-settings-desktop.png"), fullPage: true });
    await page.locator('#blockedAudit').screenshot({path:path.resolve('.artifacts/blocked-access-desktop.png')});
    for (const width of [1280,1000,760,600,390,320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(()=>scrollTo(0,0));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: path.resolve('.artifacts/blocked-access-mobile-'+width+'.png'), fullPage: true });
    }
    assert.deepEqual(errors, []);
    console.log("Relay UI: desktop/mobile and manual protocol switching passed");
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
