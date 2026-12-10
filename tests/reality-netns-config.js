"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const { runtime } = require("../web/reality-config");

// Isolate the managed TUN path from Internet, REALITY and exit reachability.
const secret = Buffer.alloc(32, 7);
const key = crypto.createPrivateKey({ key: Buffer.concat([
  Buffer.from("302e020100300506032b656e04220420", "hex"), secret,
]), format: "der", type: "pkcs8" });
const publicKey = crypto.createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");
const profile = {
  address: "exit.example.com", port: 443,
  uuid: "01381da5-93c4-424b-92c0-5093d70e07bc",
  sni: "www.example.com", publicKey, shortId: "1234",
};
const reality = process.argv[3] === "reality";
if (reality) profile.port = 18443;
const config = runtime(JSON.stringify(profile), "192.0.2.1");
config.log = { loglevel: "info" };
if (!reality) config.outbounds = [{ tag: "exit", protocol: "freedom" }];
fs.writeFileSync(process.argv[2], JSON.stringify(config));
if (reality) fs.writeFileSync(process.argv[2] + ".exit.json", JSON.stringify({
  log: { loglevel: "info" },
  inbounds: [{
    tag: "test-exit", listen: "192.0.2.1", port: 18443, protocol: "vless",
    settings: { decryption: "none", clients: [{ id: profile.uuid, flow: "xtls-rprx-vision" }] },
    streamSettings: { network: "raw", security: "reality", realitySettings: {
      target: "127.0.0.1:19443", serverNames: [profile.sni], privateKey: secret.toString("base64url"), shortIds: [profile.shortId],
    } },
  }],
  outbounds: [{ tag: "direct", protocol: "freedom", settings: {
    // Permit only this isolated lab endpoint; leave private-IP safety on elsewhere.
    finalRules: [{ action: "allow", network: "tcp", ip: ["192.0.2.1/32"], port: 18080 }],
  } }],
}));
