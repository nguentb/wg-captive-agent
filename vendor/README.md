# wg-easy v14

This is the complete, unmodified upstream source archive at commit
`380ff5c2f10e694bed903a3d82c48a6682ab53f8` from https://github.com/wg-easy/wg-easy.
It is copied byte-for-byte from the existing awg-exit vendor bundle.

The upstream CC-BY-NC-SA-4.0 license and copyright notices are preserved in
`wg-easy-v14-LICENSE` and inside the archive. No ownership of upstream code is
claimed; review the upstream license, including its noncommercial restriction,
before deployment.

Release CI verifies the archive SHA-256, builds the original Dockerfile, and
packages its image alongside Caddy, the captive/relay source and webfake. The
target VPS loads images from that single architecture-specific release archive;
it does not fetch a WireGuard image from awg-exit or build it during installation.

## Xray Core

`scripts/xray-core.env` pins the official XTLS/Xray-core release and SHA-256
digests for amd64/arm64. Packaging includes the matching unmodified release ZIP
under `.bundle/xray`; installation verifies it again before extracting the core.
`xray-LICENSE` preserves the upstream MPL-2.0 license. Installation places that
license beside the installation records in
`/usr/local/share/licenses/wg-captive-xray/LICENSE`.
