import assert from 'node:assert/strict';
assert.equal(process.env.CI, 'true', 'CI-only disposable WireGuard instance');
const base = 'http://127.0.0.1:18080/api';
const session = await fetch(base + '/session');
assert.deepEqual(await session.json(), { requiresPassword: true, authenticated: false });
const login = await fetch(base + '/session', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({password:process.env.WG_TEST_PASSWORD}) });
assert.equal(login.status,200);
const cookie=login.headers.get('set-cookie')?.split(';')[0];
assert.ok(cookie);
const headers={cookie,'Content-Type':'application/json'};
const list=async()=>{const response=await fetch(base+'/wireguard/client',{headers});assert.equal(response.status,200);return response.json();};
assert.equal((await list()).length,0);
assert.equal((await fetch(base+'/wireguard/client',{method:'POST',headers,body:JSON.stringify({name:'relay-bundle-ci-peer'})})).status,200);
const [peer]=await list();
try{
  const response=await fetch(`${base}/wireguard/client/${peer.id}/configuration`,{headers});
  assert.equal(response.status,200);
  const conf=await response.text();
  assert.ok(conf.includes('Endpoint = 127.0.0.1:51820'));
  assert.ok(conf.includes('Address = 10.8.0.2/24'));
  assert.equal(/^(Jc|S[1-4]|H[1-4]|I[1-5])\s*=/m.test(conf),false);
  assert.equal((await fetch(`${base}/wireguard/client/${peer.id}/qrcode.svg`,{headers})).status,200);
}finally{assert.equal((await fetch(`${base}/wireguard/client/${peer.id}`,{method:'DELETE',headers})).status,200);}
assert.equal((await list()).length,0);
console.log('Native WG v14 through Caddy: auth, peer, endpoint/subnet, QR and deletion passed');
