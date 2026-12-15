"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const caddy=require("../web/caddy-config");
test("Caddy admin site validates every interpolated value",()=>{
  const site=caddy.site("vpn.example.org","admin@example.org","51822","51824");
  assert.ok(site.includes("https://vpn.example.org:51822"));
  assert.ok(site.includes("reverse_proxy 127.0.0.1:51824"));
  assert.equal(site.includes("certbot"),false);
  for(const args of [["x\n}","admin@example.org","51822","51824"],["vpn.example.org","bad","51822","51824"],["vpn.example.org","admin@example.org","51822","51822"],["vpn.example.org","admin@example.org","51822","443"],["vpn.example.org","admin@example.org","65536","51824"]])assert.throws(()=>caddy.site(...args));
});
test("Caddy setup/restore preserves secrets, captive settings and original listener",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"caddy-config-")),env=path.join(dir,"agent.env"),state=path.join(dir,"caddy.json");
  try{
    fs.writeFileSync(env,"ADMIN_HOST=10.0.0.1\nADMIN_PORT=52999\nADMIN_PASSWORD_HASH='secret'\nPORTAL_URL=https://portal.example.org\nBLOCK_DNS=1\n");
    caddy.apply(env,state,path.join(dir,"stack"),"vpn.example.org","admin@example.org","51822","51824");
    const current=caddy.parse(fs.readFileSync(env,"utf8"));
    assert.equal(current.ADMIN_HOST,"127.0.0.1");assert.equal(current.ADMIN_PORT,"51824");
    assert.equal(current.ADMIN_PASSWORD_HASH,"secret");assert.equal(current.BLOCK_DNS,"1");
    caddy.apply(env,state,path.join(dir,"stack"),"vpn.example.org","admin@example.org","51823","51825");
    assert.equal(JSON.parse(fs.readFileSync(state)).originalPort,"52999");
    assert.throws(()=>caddy.apply(env,state,path.join(dir,"different-stack"),"vpn.example.org","admin@example.org","51823","51825"),/different directory/);
    caddy.restore(env,state);
    const restored=caddy.parse(fs.readFileSync(env,"utf8"));
    assert.equal(restored.ADMIN_HOST,"10.0.0.1");assert.equal(restored.ADMIN_PORT,"52999");
    assert.equal(restored.PORTAL_URL,"https://portal.example.org");assert.equal(fs.existsSync(state),false);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test("SSL scripts no longer install nginx or certbot",()=>{
  assert.equal(fs.existsSync(path.resolve(__dirname,"../scripts/wg-captive-ssl-cloudflare")),false);
  for(const file of ["wg-captive-ssl-caddy","wg-captive-ssl-remove"]){
    const source=fs.readFileSync(path.resolve(__dirname,"../scripts",file),"utf8");
    assert.equal(/apt(?:-get)? install[^\n]*(nginx|certbot)/.test(source),false);
  }
});
