"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {adminFixture}=require("./relay.test");
const {enableAwg}=require("../scripts/enable-relay-awg");

test("full install exposes WG/Xray only and rejects AWG API actions until option 2 succeeds",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"relay-capabilities-"));
  try{
    const fixture=adminFixture(dir),file=path.join(dir,"agent.env"),api=fixture.api;
    fs.appendFileSync(file,"RELAY_AWG_ENABLED=0\n");
    assert.deepEqual(Array.from(api.relayStatus(api.loadConfig()).available_protocols),["wireguard","reality"]);
    const before=fixture.commands.length;
    assert.throws(()=>api.runRelayAction("relay-select","amneziawg"),/option 2/);
    await assert.rejects(api.importRelayConf(api.loadConfig(),"invalid","amneziawg"),/option 2/);
    assert.equal(fixture.commands.length,before);
    enableAwg(file);
    assert.deepEqual(Array.from(api.relayStatus(api.loadConfig()).available_protocols),["wireguard","amneziawg","reality"]);
    await api.runRelayAction("relay-select","amneziawg");
    assert.deepEqual(Array.from(fixture.commands.at(-1).args),["relay-select","amneziawg"]);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("existing legacy installations retain AWG compatibility when flag is absent",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"relay-legacy-capabilities-"));
  try{const {api}=adminFixture(dir);assert.ok(Array.from(api.relayStatus(api.loadConfig()).available_protocols).includes("amneziawg"));}
  finally{fs.rmSync(dir,{recursive:true,force:true});}
});
