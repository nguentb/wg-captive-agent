# wg-captive-agent

Bo cai va quan ly node WireGuard, gom wg-easy v14, captive agent, relay exit,
website webfake va Caddy HTTPS. Portal thanh toan/nap tien la server rieng;
repo nay khong cai portal do va khong cai server exit.

## Chuc Nang

- Quan ly trang thai active, disabled, expired va thoi gian het han cua client.
- Redirect HTTP cua client bi khoa sang portal ngoai bang token tam thoi.
- Relay traffic client qua WireGuard, Xray REALITY/TUN, hoac AWG cai rieng.
- Chan IPv4/CIDR dich va ghi log lay mau theo user/IP VPN.
- Theo doi relay, tu ket noi lai WG va thong ke su co trong 24 gio.
- Backup SQLite va du lieu wg-easy, gui truc tiep Telegram hoac qua portal.
- Website webfake rieng; khong thay the noi dung captive portal.

## Cai Moi

Bo cai day du ho tro **Ubuntu 24.04, amd64/arm64**, chay bang root. Can kernel
WireGuard; neu dung Xray TUN, nha cung cap VPS phai cho phep `/dev/net/tun`.
Can ket noi Internet cho apt va cac dependency chua co san.

Tro DNS domain ve VPS. Mo UDP VPN (mac dinh 51820), TCP/80 va TCP/443.
Gioi han TCP/51821 va TCP/51822 theo IP quan tri ngay tu truoc khi cai; khong
de trang tao mat khau admin lan dau mo cho tat ca moi nguoi.

```bash
curl -fsSL https://raw.githubusercontent.com/nguentb/wg-captive-agent/main/scripts/install-remote.sh | sudo bash
```

Bootstrap tai archive dung kien truc, kiem tra SHA-256, giai nen roi mo menu:

```text
1. Cai dat WG + webfake + captive agent (khong AWG)
2. Cai agent + web tren server da co wg-easy
3. Cai dat relay AWG
4. Update captive agent
5. Update script
0. Thoat
```

| Muc | Thuc hien |
| --- | --- |
| 1 | Cai wg-easy, webfake, agent, Xray Core va Caddy; khong cai module/tools AWG |
| 2 | Cai agent, Xray Core, webfake va Caddy tren wg-easy v14 da chay; khong tao lai WG/container/peers |
| 3 | Chi cai AWG tren relay da co agent; thanh cong moi bat AWG trong UI |
| 4 | Update agent tu source trong goi vua tai; khong cai lai WG/webfake/Caddy hay dependency AWG |
| 5 | Tai, xac minh va mo menu bo cai moi nhat; khong update agent/restart dich vu |
| 0 | Thoat; khong cai dich vu |

Menu doc terminal nen van nhap duoc khi dung `curl | sudo bash`. Tai/cai loi
se bao loi; muc 5 tai loi giu menu cu, khong chuyen sang ban chua xac minh.
Bootstrap co the cai curl/tar/CA certificate neu thieu, truoc khi hien menu.

Sau lan mo menu dau tien, goi bo cai duoc giu tai `/opt/wg-captive-installer`.
Mo lai ngay, khong tai lai goi hay can ket noi mang:

```bash
sudo wgcaptive
```

Muc 5 tai va luu phien ban menu moi; muc 0 khong cai dich vu nhung van giu
menu/lenh mo nhanh. Cac phien ban cache cu duoc giu, khong tu xoa khi menu cu
co the van dang dung. Lenh nay doc lap voi agent; go agent khong go cache/menu.
Server cai bang ban cu chua co lenh nay can mo bo cai moi mot lan de dang ky.

**Can co GitHub Release da publish** de dung lenh tai goi. Push source len `main`
khong tu tao hay thay archive. Ban mac dinh nam trong `scripts/bundle.env` va
`scripts/install-remote.sh` (`relay-bundle-v1`); muc 5 dung latest published release
neu khong chi dinh `WG_CAPTIVE_RELEASE`. Khong can chay workflow release de update
agent tu branch main bang lenh o muc Cap Nhat ben duoi.

### Cau Hinh wg-easy

Mac dinh trong [examples/relay-stack.env](examples/relay-stack.env):

```dotenv
DOMAIN=vpn.example.com
ACME_EMAIL=admin@example.com
WG_HOST=83.141.95.87
LANG=en
PASSWORD_HASH='$2a$12$s29helMHxnEwK0Y9FU.Q2eMOFa3bt6ATZJz5gOhfhMHY99LCGBWfq'
PORT=51821
WG_PORT=51820
WG_DEFAULT_ADDRESS=10.8.0.x
WG_DEFAULT_DNS=9.9.9.9
```

Bo cai hoi tung gia tri; Enter giu gia tri hien tai, hash duoc an khi nhap.
**Thay DOMAIN, ACME_EMAIL va WG_HOST bang thong tin server dang cai.** Dia chi
`83.141.95.87` la mac dinh mau, khong phai endpoint chung. Nen dung hash bcrypt
rieng thay hash mac dinh dung chung voi bo cai AWG exit.

Compose truyen them `WG_CONFIG_PORT=WG_PORT`, `WEBUI_HOST=0.0.0.0`,
`WG_ALLOWED_IPS=0.0.0.0/0,::/0`, `UI_TRAFFIC_STATS=true`; cap NET_ADMIN/SYS_MODULE
va bat IPv4 forwarding/src_valid_mark. Relay policy cua agent hien chi la IPv4;
gia tri AllowedIPs khong dong nghia relay da ho tro IPv6.

### Dia Chi Truy Cap

| Dich vu | HTTPS ben ngoai | HTTP noi bo |
| --- | --- | --- |
| Webfake | `https://DOMAIN/` | Caddy doc file website |
| wg-easy | `https://DOMAIN:51821/` | `127.0.0.1:51825` |
| Captive admin/API | `https://DOMAIN:51822/` | `127.0.0.1:51824` |

`PORT` la cong panel **trong container**; doi no khong doi cong HTTPS public.
WireGuard UDP theo `WG_PORT`. Khong mo hai cong HTTP backend ra Internet.
Mat khau wg-easy va mat khau captive admin la hai mat khau rieng. Captive admin
chua co hash se cho tao mat khau tai trang dang nhap lan dau.

### Du Lieu Va Cai Lai

Stack nam tai `/opt/wg-captive-relay` (co the doi bang `WG_CAPTIVE_STACK_DIR`):

- `.env`: cau hinh wg-easy/domain/email; quyen 600.
- `compose.yml`, `Caddyfile`, `caddy-admin/`: dich vu va HTTPS.
- `site/`: webfake; chi copy tu `webfake/` khi chua ton tai.
- Docker volumes: `wireguard`, `caddy_data`, `caddy_config` trong project Compose.

Cai lai giu env, website da sua va volume/peers. Khong tu doi subnet relay da co.
Neu container `wg-easy` da ton tai nhung khong thuoc stack nay, bo cai tu choi,
khong tu dong tiep quan/xoa container. Panel stack cu map HTTP host 51821 can
duoc chu dong chuyen sang binding loopback 51825, giu nguyen volume.

## Captive Agent

Agent doc peers tu `wg0.json`, fallback `wg0.conf`; SQLite giu trang thai quan ly.
IPset `wg_expired` gom client disabled hoac da duoc danh dau expired.

```text
Client -> wg0 -> active: duong ra truc tiep hoac relay da chon
             -> bi khoa: HTTP redirect -> portal ngoai
                        chi cho portal IP va DNS/DoT theo cau hinh
```

HTTP cua client bi khoa duoc redirect vao cong noi bo 51823, tao token 15 phut
roi tra 302 den `PORTAL_URL?node=SERVER_NAME&token=...`. Agent cho portal IP TCP
80/443, chan traffic khac cua client bi khoa ngoai DNS/DoT duoc cho phep.
Webfake tren cong 443 khong xu ly captive redirect nay.

Trong **Settings**, dat URL portal that, ten node, dia chi server va subnet client.
Save Settings resolve IPv4 cua portal de dung cho firewall. Portal phai dang ky
dung ten node/API token de quan ly client tu xa.

Mac dinh agent sync moi 30 giay. Loi doc danh sach bi khoa khong thay ipset bang
danh sach rong; daemon ghi loi va thu lai, khong thoat de go firewall. Cac luot
sync duoc khoa de tranh cap nhat cung temporary set/chains.

### Settings Mac Dinh

Day la env **agent**, khac env wg-easy:
[examples/wg-captive-agent.env](examples/wg-captive-agent.env).

| Gia tri | Mac dinh |
| --- | --- |
| `WG_INTERFACE` / `WG_EASY_CONTAINER` | `wg0` / `wg-easy` |
| `RELAY_CLIENT_SUBNET` | `10.8.0.0/24`; bo cai dong bo theo subnet da chon |
| `BLOCK_DNS` / `BLOCK_DOT` | `0` / `0`: cho DNS 53 va TCP DoT 853 |
| `EXPIRY_CHECK_ENABLED` | `1` |
| `EXPIRY_CHECK_TIMES` | `00:10,12:10` |
| `REDIRECT_TOKEN_CLEANUP_TIMES` | `03:20,15:20` |
| `AUTO_BACKUP_ENABLED` / `AUTO_BACKUP_TIMES` | `0` / `02:00` |
| `TELEGRAM_BACKUP_ENABLED` / `BACKUP_DELIVERY` | `1` / `direct`; can credential de gui |
| `RELAY_AWG_ENABLED` | `0` tren ban cai moi; muc 3 bat sau khi cai AWG thanh cong |

Lich expiry, backup va cleanup token chay trong admin service, theo timezone cua
server. Can giu service chay; khong phu thuoc viec co mo trinh duyet hay khong.
Expiry duoc danh dau theo lich/lenh Check expiry, khong tu dong chan ngay moi lan
dong ho vuot expires_at. Gia han ve tuong lai xoa danh dau expired, khong tu bo
trang thai disabled thu cong.

`SERVER_PUBLIC_IP` duoc phat hien khi cai neu chua co. Settings luu trong SQLite
co the ghi de gia tri env khi chay; doi file env khong luon ghi de Settings da luu.

### Chan IP Va Log

Bat Block destination IPs va nhap IPv4/CIDR trong Settings. Tat chuc nang hoac
de danh sach rong se go rules so sanh/chan va dung collector. Firewall REJECT
van hoat dong neu logging khong khoi dong duoc.

Log ghi user, IP VPN, IP dich, protocol/port; co tim kiem va phan trang. Day la
log **lay mau**, khong phai moi packet: gioi han theo cap source/destination va
gioi han tong. Du lieu giu 7 ngay, toi da 50.000 dong. `Collector unavailable`
la loi/trang thai collector, khong chung minh rang client khong gui traffic.

## Relay Exit

Tab **Relay** tach Tunnel va Route. Import profile, chon giao thuc, bat Tunnel,
kiem tra ket noi roi bat Route. Dung Route va Tunnel truoc khi doi giao thuc hay
ghi de profile dang dung. Xoa profile dang chay bi tu choi.

| Giao thuc | Profile | Interface | Dependency |
| --- | --- | --- | --- |
| WireGuard | `.conf` cua exit | `wg-exit` | WireGuard/tools |
| Xray REALITY | link `vless://` tu exit | `xray-exit` | Xray Core co TUN |
| AmneziaWG | `.conf` cua exit | `awg-exit` | Cai rieng bang muc 3 |

Rule relay dung subnet client va fwmark/bang 200 trong network namespace cua
wg-easy. Client bi khoa va traffic DNS/DoT duoc tach khoi luong relay. Import
profile khong cho chay hook shell tu file cau hinh. Khong cam ket ICMP/IPv6 qua
Xray: Test TCP egress chi thu HTTPS qua SOCKS, khong chung minh toan bo TUN path.

Xray Core duoc kiem tra/cai trong muc 1, 2 va 4, truoc khi thay file agent hay dung
service. Core tuong thich duoc giu; core khong tuong thich dang chay khong bi tu
thay. ZIP chinh thuc duoc pin version/SHA-256 theo amd64/arm64 trong
`scripts/xray-core.env`. Goi release kem ZIP; source checkout tai ZIP tu upstream.

```bash
sudo wg-captive-install-xray
sudo wg-captive-agent relay-status
```

Huong dan profile va exit Xray: [docs/xray-reality.md](docs/xray-reality.md).
Muc 3 chi cai AWG tren relay, khong tao exit, khong bat tunnel/route. Co the chon
userspace backend voi `WG_CAPTIVE_AWG_MODE=go` khi chay menu. OpenVPN khong con
la transport duoc ho tro; code migration chi don transport cu va giu profile.

### Watchdog

WireGuard duoc kiem tra moi phut. Khi probe fail: kiem tra tiep cach nhau 5 giay;
3 lan fail lien tiep moi reconnect. Sau reconnect probe ngay; neu van fail tiep
tuc retry cach nhau 5 giay, dung khi probe thanh cong hoac operator tat tunnel.
Probe song song, timeout 5 giay. UP/handshake moi khong duoc coi la du Internet.

AWG co watchdog rieng theo RX/probe va cooldown; khong dung cung nhip retry WG.
Xray duoc supervisor quan ly TUN/routing, khong co cung watchdog probe nhu WG.
Thong ke su co/tu phuc hoi 24 gio duoc luu nen van xem duoc khi mo lai web.
UI chi poll trang thai khi can; service nen van chay khi dong trinh duyet.

## Backup Va Restore

Backup thu cong tu Settings hoac bat Automatic backup. Moi archive co:

- `state-db`: snapshot SQLite, gom user, han dung, Settings, profile relay,
  token va cac bang lich su hien co.
- `wg0.json`: ban sao du lieu wg-easy de **khoi phuc thu cong**.
- `metadata`: node, thoi gian va thong tin tong hop.

Backup bao loi neu khong doc duoc JSON tu wg-easy dang cau hinh hoac JSON sai;
khong tu thay bang `{}`. File tam/archive dang do duoc don khi tao backup loi.

**Restore chi khoi phuc trang thai agent va profile relay, khong ghi de peers
wg-easy.** Ban chu dong restore `wg0.json`/du lieu WG thu cong. Restore kiem tra
SQLite va thu migration tren ban tam truoc khi dung relay/thay DB hien tai.
Profile WG/AWG/Xray duoc tai tao; relay co enabled trong snapshot duoc bat lai.
Can cai dung dependency va subnet cua node dich truoc khi restore.

Day khong phai backup toan bo VPS: khong kem agent env, env/Compose cua stack,
webfake tuy chinh, Caddy config/SSL volumes hay Docker images. Mat khau admin
trong env khong duoc khoi phuc. Khong coi archive nay la thay the backup volume
Docker/website/cau hinh he thong khi chuyen VPS.

Archive chua private keys va token, khong ma hoa dau cuoi. Giu nhu du lieu bi mat.
Backup local nam tai `/var/backups/wg-captive`; khong co lich tu dong xoa archive
local. Backup/lich backup can admin service chay, khong can mo web.

### Gui Telegram

- `Direct to Telegram`: dat bot token va chat ID tren node.
- `Via portal server`: dat HTTPS Portal URL, Server name dung ten da dang ky
  tren portal, va Portal node API token da dang ky cho node. Khong can bot token
  tren node; server portal nhan archive roi gui Telegram.

Portal upload gioi han 40 MiB. `Queued` chi la portal da nhan/cho xu ly, chua
chac da gui Telegram. Gui loi van giu file local, khong fallback am tham sang
Telegram truc tiep. Portal ngoai phai ho tro `POST /api/v1/backups` va duoc cau
hinh bot/chat ID rieng. Repo portal: [wg-captive-portal](https://github.com/nguentb/wg-captive-portal).

## Cap Nhat

Muc 4 update agent tu **ban bundle vua tai**. De lay source moi nhat tu main ma
khong cho release bundle:

```bash
sudo wg-captive-update
```

Updater giu env/DB va peers, khong cai dependency AWG. No restart agent/admin/
redirect va cac service AWG/Xray dang active, sau do thu restore relay. Co the
gian doan tunnel dang dung; nen chon thoi diem bao tri. Khong dung muc 5 de thay
cho muc 4: muc 5 chi mo bo cai moi, chua trien khai agent moi len server.

### Agent Tren wg-easy Da Co

Dung **muc 2** cho Ubuntu 24.04 da co wg-easy v14 dang chay tren Docker bridge.
Nhap ten container (mac dinh `wg-easy`), domain/email SSL va portal URL.
Bo cai doc subnet IPv4 /24 truc tiep tu `wg0`, doc gateway Docker va kiem tra
du lieu v14. Khong doi mat khau, volume/peers, UDP port hay binding panel cua WG.
Khong cai module AWG va khong dung/tao lai container WG.

Stack web rieng tai `/opt/wg-captive-existing`: webfake `https://DOMAIN/`,
captive admin `https://DOMAIN:51822`. Panel wg-easy van giu URL/HTTP/HTTPS hien co,
khong tu dong duoc boc SSL o muc 2. Caddy can cong 80/443 trong; nginx/SSL cu
phai duoc go hoac di chuyen thu cong truoc. Container host-network, nhieu gateway
khac nhau hoac khong co IPv4 /24 can cau hinh agent thu cong. Container thuoc
stack full thi dung muc 1, khong dung muc 2 de tao them Caddy.

Khong dung muc 1 de tiep quan container ngoai stack. Neu can cai thu cong, clone source va cai
rieng agent, giu nguyen wg-easy/web hien co:

```bash
git clone https://github.com/nguentb/wg-captive-agent.git
cd wg-captive-agent
sudo bash scripts/install-agent-deps.sh
sudo env WG_CAPTIVE_AWG_MODE=skip bash install.sh
```

Sua `/etc/wg-captive-agent.env`: dung container/duong dan du lieu hien tai,
portal/subnet that. Khi chua co HTTPS, de admin chi bind loopback va truy cap
qua SSH forwarding de tao mat khau, Save Settings va resolve portal IP.
`install.sh` khong tu enable toan bo service ung dung; sau khi cau hinh:

```bash
sudo systemctl enable --now wg-captive-agent wg-captive-admin wg-captive-redirect
sudo systemctl enable wg-captive-relay-restore
```

Cai HTTPS Caddy doc lap can Docker va Compose v2 da san sang:

```bash
sudo captive_ssl_caddy --domain DOMAIN_THAT --email EMAIL_THAT
```

## HTTPS

Caddy tu xin/gia han SSL, khong can Cloudflare API token. DNS A/AAAA phai dung,
TCP/80 va TCP/443 phai toi duoc VPS; AAAA neu co cung phai truy cap duoc.
Domain/proxy phai ho tro cong HTTPS public da chon. Caddy su dung host network
tren Linux de truy cap cac backend loopback.

Bo cai full dung chung Caddy trong `/opt/wg-captive-relay`; agent doc lap dung
`/opt/wg-captive-caddy`. State SSL admin nam tai `/etc/wg-captive-caddy.json`.
Cong da bi dich vu khac chiem se bao loi, khong tu dung nginx/website khac.

Cong cu cai SSL nginx/Cloudflare cu da bi bo. Chi con
[huong dan go SSL cu](docs/remove-legacy-ssl.md), khong con alias cai cu hay tu
dong migrate nginx. Khong dung lenh go Caddy ben duoi cho SSL nginx cu.

```bash
sudo captive_ssl_remove
```

Lenh nay chi go route HTTPS admin cua Caddy va khoi phuc listener HTTP truoc do;
khong go webfake/WG panel, volumes hay certificate. Kiem tra/gioi han truy cap
HTTP truoc khi go. Neu Caddy reload loi, giu cau hinh admin hien co.

## API Va Chan Doan

Tao token trong Settings, dung header `Authorization: Bearer TOKEN`.
`GET /api/v1` tra danh sach endpoint hien ho tro. Vi du:

```bash
curl --fail -H 'Authorization: Bearer TOKEN' https://DOMAIN:51822/api/v1/state
sudo wg-captive-agent status
sudo wg-captive-agent relay-status
sudo journalctl -u wg-captive-agent -u wg-captive-admin -n 80 --no-pager
sudo journalctl -u wg-captive-reality -u wg-captive-blocklog -n 80 --no-pager
```

API chinh: `/api/v1/clients`, `/api/v1/settings`, `/api/v1/relay/action`,
`/api/v1/relay/import`, `/api/v1/relay/health`, `/api/v1/blocked-access`,
`POST /api/v1/backup`, `POST /api/v1/restore` (multipart field `backup`).
API thanh cong/probe thanh cong khong thay the kiem tra Internet tu thiet bi VPN.

## Go Agent

Sao luu truoc khi go: uninstaller xoa DB, env, profile va rules/service agent.
Dung source da clone/tai ve; de giu archive backup local:

```bash
sudo env KEEP_BACKUPS=1 bash uninstall.sh
```

Khong dat `KEEP_BACKUPS=1` se xoa ca thu muc backup local. Uninstaller go route
Caddy admin truoc, giu stack webfake/wg-easy va Docker volumes; khong go package
he thong hay Xray Core dung chung. Kiem tra listener HTTP sau khi go SSL.

## Source Va Phat Hanh

| Noi dung | Vi tri |
| --- | --- |
| Menu/bootstrap/stack | `scripts/install-menu.sh`, `scripts/install-remote.sh`, `scripts/install-relay-stack.sh` |
| Firewall/relay/watchdog | `bin/` |
| Admin, backup, profile validation | `web/` |
| Mau env | `examples/` |
| Service | `systemd/` |
| Webfake goc | `webfake/` |
| Source WG va license upstream | `vendor/` |
| Release CI | `.github/workflows/publish-relay-bundle.yml` |

WG v14 source duoc vendored/pin commit va SHA-256; build thanh
`local/wg-captive-easy:14-bundle1`. Caddy pin trong `scripts/bundle.env`; Xray pin
trong `scripts/xray-core.env`. Release theo kien truc kem source, webfake,
WG/Caddy images va ZIP Xray. VPS load image, khong build WG khi dung bundle.
apt/module AWG va dependency he thong van co the can tai rieng.

Source checkout khong co image bundle se build WG tu archive trong `vendor/`
va pull Caddy. Day la duong cai dev, khong phai cam ket offline/chi mot download.

```bash
node --test tests/*.test.js
bash tests/install-menu.test.sh
bash tests/captive-sync.test.sh
bash tests/relay-errors.test.sh
```

UI test: `node tests/relay-ui.js` voi Playwright/Chromium (hoac `CHROME_BIN`).
Tests netns/native WG can Linux/quyen phu hop; khong chay tuy tien tren VPS dang
phuc vu. Tests khong thay the fresh-install va ACME/tunnel test tren server that.

Sau khi commit, chay workflow **Publish relay/captive bundle** de build amd64/
arm64, kiem thu va publish Release. Release da publish khong bi ghi de; tang
`RELAY_BUNDLE_RELEASE` va default tag bootstrap khi tao ban release moi.
Dong goi local can Docker images dung kien truc:

```bash
bash scripts/package-relay.sh amd64
```

Archive va checksum nam trong `dist/`, khong commit vao Git. `--working-tree`
chi danh cho goi preview local chua commit, khong phai release chinh thuc.

### License Va Gioi Han

Giu license upstream trong `vendor/`. Source wg-easy v14 kem license
CC-BY-NC-SA-4.0, co han che thuong mai; can tu kiem tra quyen su dung truoc khi
trien khai dich vu. Xray giu license MPL-2.0. Ban WG v14 vendored cu van co canh
bao dependency tu upstream; pin version khong co nghia da xu ly het canh bao.
