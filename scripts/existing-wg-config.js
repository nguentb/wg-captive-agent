"use strict";
const net = require('node:net');
const { subnet } = require('./configure-relay-stack');

function inspectExisting(info, addresses) {
  if (!info?.State?.Running) throw Error('wg-easy must be running');
  const name = String(info.Name || '').replace(/^\//, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw Error('Invalid container name');
  if (info.Config?.Labels?.['com.docker.compose.project'] === 'wg-captive-relay') throw Error('This container belongs to the full installer; use option 1');
  if (info.HostConfig?.NetworkMode === 'host') throw Error('Option 2 requires a Docker bridge network; configure host-mode agent manually');
  const gateways = [...new Set(Object.values(info.NetworkSettings?.Networks || {}).map(n => n.Gateway).filter(ip => net.isIP(ip) === 4))];
  if (gateways.length !== 1) throw Error('Cannot unambiguously detect the container IPv4 gateway');
  const found = addresses.flatMap(n => n.addr_info || []).filter(a => a.family === 'inet');
  if (found.length !== 1 || found[0].prefixlen !== 24 || net.isIP(found[0].local) !== 4) throw Error('Existing wg0 must have one private IPv4 /24 address');
  const template = found[0].local.replace(/\.\d+$/, '.x');
  subnet(template);
  return { CAPTIVE_WG_CONTAINER: name, CAPTIVE_DOCKER_GATEWAY: gateways[0], WG_DEFAULT_ADDRESS: template };
}
if (require.main === module) {
  const fs = require('node:fs');
  try {
    const [info, addresses] = process.argv.slice(2).map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
    for (const [key, value] of Object.entries(inspectExisting(info[0], addresses))) console.log(`${key}='${value}'`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { inspectExisting };
