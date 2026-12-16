"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { validateStack, checkRoutes, checkPanelBindings, configureAgent, parseEnv } = require("../scripts/configure-relay-stack");
const env = { DOMAIN:"vpn.example.org", ACME_EMAIL:"admin@example.org", WG_HOST:"203.0.113.25", WG_PORT:"51820",
  WG_DEFAULT_ADDRESS:"10.8.0.x", WG_DEFAULT_DNS:"9.9.9.9", PASSWORD_HASH:"$2a$12$" + "a".repeat(53), CAPTIVE_DOCKER_GATEWAY:"172.18.0.1" };

test("full installer validates shell/Compose values and private subnet", () => {
  assert.equal(validateStack(env), "10.8.0.0/24");
  for (const patch of [{DOMAIN:"x;touch /tmp/x"},{ACME_EMAIL:"bad"},{WG_HOST:"x\nBAD=1"},{WG_PORT:"051820"},{WG_PORT:"65536"},{WG_DEFAULT_ADDRESS:"8.8.8.x"},{WG_DEFAULT_ADDRESS:"10.08.0.x"},{WG_DEFAULT_DNS:""},{PASSWORD_HASH:"bad'"}]) assert.throws(()=>validateStack({...env,...patch}));
});

test("WG defaults match AWG exit and support configurable panel language/port", () => {
  const defaults = parseEnv(fs.readFileSync(path.resolve(__dirname, '../examples/relay-stack.env'), 'utf8'));
  assert.equal(defaults.WG_PORT, '51820');
  assert.equal(defaults.PORT, '51821');
  assert.equal(defaults.LANG, 'en');
  assert.equal(defaults.WG_DEFAULT_DNS, '9.9.9.9');
  assert.equal(defaults.PASSWORD_HASH, '$2a$12$s29helMHxnEwK0Y9FU.Q2eMOFa3bt6ATZJz5gOhfhMHY99LCGBWfq');
  assert.equal(validateStack({...defaults, DOMAIN:'vpn.example.org', PORT:'52999', LANG:'vi'}), '10.8.0.0/24');
  for (const patch of [{PORT:'0'}, {PORT:'65536'}, {PORT:"51821'"}, {LANG:'en\nBAD=1'}]) assert.throws(()=>validateStack({...defaults,...patch}));
  checkPanelBindings({'52999/tcp':[{HostIp:'127.0.0.1',HostPort:'51825'}]}, '52999');
  assert.throws(()=>checkPanelBindings({'51821/tcp':[{HostIp:'127.0.0.1',HostPort:'51825'}]}, '52999'));
});

test("full installer rejects overlaps, including broad host routes", () => {
  checkRoutes([{dst:"default"},{dst:"172.18.0.0/16"}], "10.8.0.0/24");
  for (const dst of ["10.8.0.0/24","10.8.0.2/32","10.0.0.0/8"]) assert.throws(()=>checkRoutes([{dst}],"10.8.0.0/24"), /overlaps/);
});

test("WG HTTPS uses 51821 while HTTP stays private on 51825",()=>{
  checkPanelBindings({'51821/tcp':[{HostIp:'127.0.0.1',HostPort:'51825'}]});
  for(const binding of [{HostIp:'127.0.0.1',HostPort:'51821'},{HostIp:'0.0.0.0',HostPort:'51825'}])assert.throws(()=>checkPanelBindings({'51821/tcp':[binding]}),/Migrate/);
  const caddy=fs.readFileSync(path.resolve(__dirname,'../scripts/relay-stack.Caddyfile'),'utf8');
  assert.ok(caddy.includes('https://{$DOMAIN}:51821'));
  assert.ok(caddy.includes('reverse_proxy 127.0.0.1:51825'));
  assert.equal(caddy.includes('handle_path /wg/'),false);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"captive-stack-"));
  const dbPath=path.join(dir,"state.db"), file=path.join(dir,"agent.env");
  fs.writeFileSync(file,`STATE_DB=${dbPath}\nADMIN_PASSWORD_HASH='keep-secret'\nSERVER_NAME=relay-old\n`);
  const db=new DatabaseSync(dbPath);
  db.exec("CREATE TABLE node_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP); INSERT INTO node_config(key,value) VALUES('PORTAL_URL','https://1.1.1.1/portal'),('AUTO_BACKUP_ENABLED','1'); CREATE TABLE client_state(ip TEXT PRIMARY KEY,disabled INTEGER); INSERT INTO client_state VALUES('10.8.0.2',1);");
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {db,file};
}

test("stack integration retains portal, captive client states, secrets and backup settings", async t => {
  const {db,file}=fixture(t);
  const patch=await configureAgent(env,file);
  assert.equal(patch.PORTAL_URL,"https://1.1.1.1/portal");
  assert.equal(patch.PORTAL_IP,"1.1.1.1");
  const saved=parseEnv(fs.readFileSync(file,"utf8"));
  assert.equal(saved.WG_EASY_CONTAINER,"wg-easy");
  assert.equal(saved.RELAY_CLIENT_SUBNET,"10.8.0.0/24");
  assert.equal(saved.RELAY_AWG_ENABLED,"0");
  assert.equal(db.prepare("SELECT value FROM node_config WHERE key='RELAY_AWG_ENABLED'").get().value,"0");
  assert.equal(saved.ADMIN_PASSWORD_HASH,"keep-secret");
  assert.equal(db.prepare("SELECT disabled FROM client_state").get().disabled,1);
  assert.equal(db.prepare("SELECT value FROM node_config WHERE key='AUTO_BACKUP_ENABLED'").get().value,"1");
});

test("existing-WG integration retains the selected container instead of hardcoding wg-easy", async t => {
  const {file}=fixture(t);
  const patch=await configureAgent({...env,CAPTIVE_WG_CONTAINER:'my-wg'},file);
  assert.equal(patch.WG_EASY_CONTAINER,'my-wg');
  assert.equal(parseEnv(fs.readFileSync(file,'utf8')).WG_EASY_CONTAINER,'my-wg');
});

test("invalid portal or gateway cannot rewrite captive configuration", async t => {
  const {file}=fixture(t), before=fs.readFileSync(file,"utf8");
  for(const patch of [{CAPTIVE_DOCKER_GATEWAY:"bad"},{CAPTIVE_PORTAL_URL:"javascript:alert(1)"},{CAPTIVE_PORTAL_URL:"https://user:pass@1.1.1.1"}]) {
    await assert.rejects(configureAgent({...env,...patch},file));
    assert.equal(fs.readFileSync(file,"utf8"),before);
  }
});

test("existing relay subnet cannot be silently replaced", async t => {
  const {db,file}=fixture(t), before=fs.readFileSync(file,"utf8");
  db.exec("CREATE TABLE relay_config(id INTEGER PRIMARY KEY,client_subnet TEXT); INSERT INTO relay_config VALUES(1,'10.99.0.0/24')");
  await assert.rejects(configureAgent(env,file),/subnet differs/);
  assert.equal(fs.readFileSync(file,"utf8"),before);
});

test("fresh custom subnet is persisted in SQLite, not reset to agent defaults", async t => {
  const {db,file}=fixture(t);
  await configureAgent({...env,WG_DEFAULT_ADDRESS:"10.6.0.x"},file);
  assert.equal(db.prepare("SELECT client_subnet FROM relay_config WHERE id=1").get().client_subnet,"10.6.0.0/24");
});

test("AWG installed separately remains enabled when full stack is rerun", async t => {
  const {db,file}=fixture(t);
  const {enableAwg}=require("../scripts/enable-relay-awg");
  enableAwg(file);
  await configureAgent(env,file);
  assert.equal(parseEnv(fs.readFileSync(file,"utf8")).RELAY_AWG_ENABLED,"1");
  assert.equal(db.prepare("SELECT value FROM node_config WHERE key='RELAY_AWG_ENABLED'").get().value,"1");
});

test("webfake export includes every locally referenced asset", () => {
  const root=path.resolve(__dirname,"../webfake"), missing=new Set();
  const scan=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const file=path.join(dir,entry.name);
    if(entry.isDirectory())scan(file);
    else if(/\.(html|js|css)$/.test(file)) {
      for(const match of fs.readFileSync(file,"utf8").matchAll(/(?:["'`(])((?:\/assets\/|\/(?:favicon[^/"'` )]*|apple-touch-icon\.png|site\.webmanifest))[^"'` )]*)/g)) {
        const resource=match[1].split(/[?#]/)[0].slice(1);
        if(!fs.existsSync(path.join(root,resource)))missing.add(resource);
      }
    }
  }};
  assert.ok(fs.existsSync(path.join(root,"index.html")));scan(root);assert.deepEqual([...missing],[]);
});
