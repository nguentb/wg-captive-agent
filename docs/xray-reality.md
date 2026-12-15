# Xray REALITY relay

## Exit

Use a Linux [Xray-core release](https://github.com/XTLS/Xray-core/releases/tag/v26.11.9)
with native TUN support on the relay. Agent installation and updates automatically
check `/usr/local/bin/xray` and install the pinned upstream core when needed.
Release bundles include its ZIP; source installations download it from the official
release. Both paths verify SHA-256 and test the managed TUN configuration before
installation. Compatible existing cores are preserved, and incompatible running
cores are not replaced. The AWG-only installer does not install Xray.
The VPS must provide `/dev/net/tun` before starting a TUN tunnel.
There is no need to install the captive agent on the exit.

On the exit generate a UUID, an X25519 key pair, and a short ID:

```sh
xray uuid
xray x25519
openssl rand -hex 8
```

Configure the exit's Xray service with the following JSON, replacing the
placeholders. Choose a reachable TLS target using the
[REALITY target guidance](https://xtls.github.io/en/config/transports/reality.html).
The target must not point back to the REALITY listener.

```json
{
  "log": { "loglevel": "warning" },
  "inbounds": [{
    "listen": "0.0.0.0",
    "port": 8443,
    "protocol": "vless",
    "settings": {
      "decryption": "none",
      "clients": [{ "id": "UUID", "flow": "xtls-rprx-vision" }]
    },
    "streamSettings": {
      "network": "raw",
      "security": "reality",
      "realitySettings": {
        "target": "TARGET_NAME:443",
        "serverNames": ["TARGET_NAME"],
        "privateKey": "EXIT_PRIVATE_KEY",
        "shortIds": ["SHORT_ID"]
      }
    }
  }],
  "outbounds": [{ "protocol": "freedom" }]
}
```

Protect the server JSON so only its service account and administrators can
read the private key. Run `xray run -test -config /path/to/server.json`
before starting the service. Allow TCP 8443 to the exit. If Caddy owns TCP 443,
leave it there; a second process cannot bind the same address and TCP port.

## Relay

1. Install or update the agent on the relay; Xray Core is checked automatically.
   To repeat the core check, run `sudo wg-captive-install-xray`. The relay unit
   creates `xray-exit` in wg-easy's network namespace (or on the host in host
   mode), with no automatic system routes or resolver changes.
2. In **Relay > Xray REALITY**, paste a compatible `vless://` link.
3. Stop the current transport and route before selecting Xray. Start
   **Tunnel** alone. **Test TCP egress** uses a new HTTPS request to
   Cloudflare through Xray's loopback SOCKS listener on TCP 51824. It does
   not test the forwarded TUN path, UDP, or long-term reachability.
4. Enable **Route** and test real client traffic: public IPv4, TCP and UDP,
   permitted DNS bypass, disabled clients and blocked destinations.
   Do not assume that ICMP or IPv6 egress is covered by this IPv4 relay policy.
   The managed client uses
   [Vision's UDP/443-enabled flow](https://xtls.github.io/en/config/outbounds/vless.html#flow)
   (`xtls-rprx-vision-udp443`) to forward QUIC as well as other UDP. Xray removes
   that client-only suffix on the wire; the exit keeps its normal Vision flow.
   Test TCP, QUIC and non-QUIC UDP separately; a successful SOCKS TCP probe does
   not prove that these forwarded paths work.
5. Keep the previous profile available for rollback. To switch back, turn off
   Xray Route and Tunnel first.

The existing mark-based IPv4 routing remains in the agent; Xray uses no
MASQUERADE on the TUN. Once applied, the Xray route table has a prohibit
fallback to prevent marked traffic from escaping to main if the TUN drops.
The relay chain explicitly permits established/related replies from the TUN
to the client subnet through the configured WireGuard interface. TCP must
not depend on the namespace's FORWARD policy being ACCEPT.
The service restarts failed processes. The TCP egress test is on demand,
not an automatic endpoint failover or the WG/AWG watchdog.

The supervisor logs the installed core version and validates the generated
configuration with that core before launching it. If the TUN does not become
UP within 30 seconds, startup fails instead of waiting indefinitely. A
failed route reapply preserves the requested Route state so the supervisor
can retry on the next three-second pass. Manual Route-off is still respected.

When `xray-exit` becomes UP, the supervisor disables IPv4 reverse-path
filtering for that TUN before reapplying routes. Linux uses the maximum of
`conf/all/rp_filter` and the interface value, so both must be zero. Before
lowering `all`, the supervisor preserves the effective filtering level on
every other existing interface and on `default`. Settings are changed only
inside the selected wg-easy network namespace (or the host namespace when
explicitly configured with `WG_EASY_CONTAINER=host`). This fixes the case
where SYN-ACK packets enter `xray-exit` but never reach `wg0`.

Original settings are restored on normal stop or startup failure, unless
an administrator changed them meanwhile. A replacement container is never
modified during cleanup. Forced termination with SIGKILL cannot run this
cleanup. A failed preparation stops startup rather than applying routes
with a broken return path. The log reports `Xray namespace rp_filter prepared`.

No external `ExecStartPost` helper is required. If an earlier manual workaround
created `/etc/systemd/system/wg-captive-reality.service.d/rpf-fix.conf`, leave
that drop-in disabled, reload systemd, and restart Tunnel through the portal
after updating. The old helper file alone has no effect while not referenced.

For troubleshooting on the relay, capture these after starting Tunnel:

```sh
sudo /usr/local/bin/xray version
sudo journalctl -u wg-captive-reality -n 100 --no-pager
sudo wg-captive-agent relay-status
```

Do not share the profile URL, UUID, runtime JSON or private keys. A core
configuration error, missing TUN, failed SOCKS egress, and failed forwarded
client traffic are different failure stages; a local test alone cannot
confirm the live relay-to-exit connection.

## Isolated Linux TCP Regression Test

`tests/reality-tcp-netns.test.sh` creates three temporary namespaces and checks
an actual TCP handshake and a 1 MiB HTTP response. It can exercise either a
direct TUN outbound or the full local VLESS REALITY path with a private test
TLS target. No public exit credentials are used.

Generate a fixture with
`node tests/reality-netns-config.js /tmp/xray-lab.json reality`, then run the
namespace test as root with `XRAY_BIN`, `XRAY_TEST_CONFIG=/tmp/xray-lab.json`,
`XRAY_TEST_MODE=reality`, `TEST_OPENSSL_BIN`, `XRAY_TEST_AGENT_RULES=1`, and
`TEST_FORWARD_DROP=1`. The test requires Linux iproute2, iptables/ipset,
BusyBox HTTP/wget, Bash, OpenSSL and an Xray core supporting native TUN.
The optional loader variables support a portable test toolchain.
The test changes only its own namespaces and removes them on exit.
