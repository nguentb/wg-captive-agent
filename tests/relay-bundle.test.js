"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const root=path.resolve(__dirname,"..");
test("vendored WG v14 source is pinned and license included",()=>{
  const hash=crypto.createHash("sha256").update(fs.readFileSync(path.join(root,"vendor/wg-easy-v14-source.tar.gz"))).digest("hex");
  assert.equal(hash,"21ccd33921ff51ce0746f6c6ea7dd382e87a75c176d109fac1619ff6b1d0cf09");
  assert.ok(fs.readFileSync(path.join(root,"vendor/wg-easy-v14-LICENSE"),"utf8").length>1000);
});
test("official bundle contains both images and bootstrap verifies checksum",()=>{
  const pack=fs.readFileSync(path.join(root,"scripts/package-relay.sh"),"utf8"),boot=fs.readFileSync(path.join(root,"scripts/install-remote.sh"),"utf8");
  assert.ok(pack.includes('docker save "$WG_LOCAL_IMAGE" "$CADDY_IMAGE"'));
  assert.ok(pack.includes('git -C "$root" archive HEAD'));
  assert.ok(boot.includes('releases/download/'));
  assert.ok(boot.includes('sha256sum -c -'));
  const install=fs.readFileSync(path.join(root,"scripts/install-relay-stack.sh"),"utf8");
  assert.equal(install.includes('nguentb/awg-exit/releases'),false);
  assert.equal(install.includes('docker pull'),false);
});
test("release/image pins are consistent across bootstrap, Compose and SSL",()=>{
  const pins=Object.fromEntries(fs.readFileSync(path.join(root,"scripts/bundle.env"),"utf8").trim().split(/\r?\n/).map(line=>line.split("=")));
  const read=file=>fs.readFileSync(path.join(root,file),"utf8");
  assert.ok(read("scripts/install-remote.sh").includes("WG_CAPTIVE_RELEASE:-"+pins.RELAY_BUNDLE_RELEASE));
  assert.ok(read("scripts/relay-stack.compose.yml").includes(pins.WG_LOCAL_IMAGE));
  assert.ok(read("scripts/relay-stack.compose.yml").includes(pins.CADDY_IMAGE));
  assert.ok(read("scripts/wg-captive-ssl-caddy").includes(pins.CADDY_IMAGE));
});
