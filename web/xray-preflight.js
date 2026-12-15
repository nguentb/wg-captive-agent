"use strict";
const { runtime } = require("./reality-config");
// Parse the exact managed TUN/VLESS shape without dialing a real exit.
function preflight() {
  return runtime(JSON.stringify({address:"example.org",port:443,uuid:"01381da5-93c4-424b-92c0-5093d70e07bc",sni:"example.org",publicKey:Buffer.alloc(32,9).toString("base64url"),shortId:"1234"}),"127.0.0.1");
}
if(require.main===module)process.stdout.write(JSON.stringify(preflight())+"\n");
module.exports={preflight};
