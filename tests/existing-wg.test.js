"use strict";
const test = require('node:test'), assert = require('node:assert/strict');
const { inspectExisting } = require('../scripts/existing-wg-config');
const info = { Name:'/my-wg', State:{Running:true}, Config:{Labels:{}}, HostConfig:{NetworkMode:'bridge'}, NetworkSettings:{Networks:{bridge:{Gateway:'172.17.0.1'}}} };
const addresses = [{addr_info:[{family:'inet',local:'10.6.0.1',prefixlen:24}]}];
test('existing WG detects container, live subnet and gateway without changing it', () => {
  assert.deepEqual(inspectExisting(info, addresses), {CAPTIVE_WG_CONTAINER:'my-wg',CAPTIVE_DOCKER_GATEWAY:'172.17.0.1',WG_DEFAULT_ADDRESS:'10.6.0.x'});
});
test('existing WG rejects stopped, full-owned, host, ambiguous and invalid networks', () => {
  for(const patch of [{State:{Running:false}}, {HostConfig:{NetworkMode:'host'}}, {Config:{Labels:{'com.docker.compose.project':'wg-captive-relay'}}}, {NetworkSettings:{Networks:{a:{Gateway:'172.17.0.1'},b:{Gateway:'172.18.0.1'}}}}]) assert.throws(()=>inspectExisting({...info,...patch},addresses));
  for(const addr of [[],[{addr_info:[{family:'inet',local:'10.6.0.1',prefixlen:16}]}],[{addr_info:[{family:'inet',local:'8.8.8.1',prefixlen:24}]}]]) assert.throws(()=>inspectExisting(info,addr));
});
