"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {preflight}=require("../web/xray-preflight");
const root=path.resolve(__dirname,"..");
test("Xray installer validates the same managed TUN/VLESS runtime shape",()=>{
  const config=preflight();
  assert.equal(config.inbounds[0].protocol,"tun");
  assert.equal(config.inbounds[0].settings.name,"xray-exit");
  assert.equal(config.outbounds[0].protocol,"vless");
  assert.equal(config.outbounds[0].settings.vnext[0].address,"127.0.0.1");
  assert.equal(config.outbounds[0].streamSettings.security,"reality");
});
test("Xray is installed before service changes, not by AWG-only menu",()=>{
  const install=fs.readFileSync(path.join(root,"install.sh"),"utf8");
  assert.ok(install.indexOf('bash scripts/install-xray-core.sh')<install.indexOf('systemctl stop'));
  assert.ok(install.includes('web/xray-preflight.js'));
  const menu=fs.readFileSync(path.join(root,"scripts/install-menu.sh"),"utf8");
  const awg=menu.slice(menu.indexOf('2|awg)'),menu.indexOf('3|update)'));
  assert.equal(awg.includes('install-xray-core'),false);
  const packageScript=fs.readFileSync(path.join(root,"scripts/package-relay.sh"),"utf8");
  assert.ok(packageScript.includes('fetch-xray-core.sh'));
  assert.ok(packageScript.includes('.bundle/xray'));
});
test("official Xray release pins include both architecture digests and license",()=>{
  const pins=Object.fromEntries(fs.readFileSync(path.join(root,"scripts/xray-core.env"),"utf8").trim().split(/\r?\n/).map(line=>line.split('=')));
  assert.equal(pins.XRAY_CORE_VERSION,"v26.11.9");
  for(const arch of ['AMD64','ARM64'])assert.match(pins[`XRAY_${arch}_SHA256`],/^[a-f0-9]{64}$/);
  assert.ok(fs.readFileSync(path.join(root,'vendor/xray-LICENSE'),'utf8').includes('Mozilla Public License'));
});
