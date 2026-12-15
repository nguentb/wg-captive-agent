# Go SSL nginx/Cloudflare Cu

Chi ap dung cho SSL admin do bo cai wg-captive cu tao. Caddy moi khong dung
Cloudflare API token hay certbot. Khong dung lenh `captive_ssl_remove` de go SSL
nginx cu: lenh nay hien chi quan ly route admin cua Caddy.

## Sao Luu

Thuc hien qua SSH; trang admin HTTPS cu se ngung truy cap sau buoc go vhost.
Giu nguyen listener HTTP noi bo trong `/etc/wg-captive-agent.env` (thuong la
`127.0.0.1:51824`), khong mo HTTP admin ra Internet.

```bash
sudo install -d -m 0700 /root/wg-captive-old-ssl-backup
sudo cp -a /etc/wg-captive-agent.env /root/wg-captive-old-ssl-backup/
sudo cp -a /etc/wg-captive-ssl-cloudflare.env /root/wg-captive-old-ssl-backup/
sudo cp -a /etc/nginx/sites-available/wg-captive-admin /root/wg-captive-old-ssl-backup/
```

Neu file khong ton tai, kiem tra lai server co dung SSL cu hay khong truoc khi
tiep tuc. Thu muc backup co the chua token; giu quyen rieng tu.

## Go Vhost Cu

Chi xoa cac file rieng cua wg-captive, khong go nginx/certbot hay dung timer chung:

```bash
sudo rm -f /etc/nginx/sites-enabled/wg-captive-admin
sudo rm -f /etc/nginx/sites-available/wg-captive-admin
sudo rm -f /etc/letsencrypt/renewal-hooks/deploy/wg-captive-nginx-reload
sudo nginx -t
```

Chi khi `nginx -t` thanh cong moi reload:

```bash
sudo systemctl reload nginx
```

Neu kiem tra loi, dung lai va sua/hoan tac vhost truoc khi reload. Khong restart
WireGuard, khong doi tunnel/route, khong xoa peer hay DB captive.

## Chung Chi Va Token

Liet ke chung chi cu neu certbot van duoc cai:

```bash
sudo certbot certificates
```

Chi xoa certificate cua admin cu neu da chac chan khong website/dich vu khac
dung no. Dung dung `Certificate Name` hien trong ket qua tren:

```bash
sudo certbot delete --cert-name TEN_CERT_ADMIN_CU
```

Sau khi da xoa certificate rieng, moi xoa credential rieng cua no:

```bash
sudo rm -f /etc/letsencrypt/cloudflare-wg-captive-admin.ini
```

Neu certificate van duoc dung chung, giu credential can cho renewal va khong thu
hoi token Cloudflare do cho den khi da chuyen cac dich vu dung chung. Khong xoa
thu muc `/etc/letsencrypt` hay go certbot timer cua toan server.

## Don Lenh Cu

```bash
sudo rm -f /etc/wg-captive-ssl-cloudflare.env
sudo rm -f /usr/local/bin/wg-captive-ssl-cloudflare
sudo rm -f /usr/local/bin/captive_ssl_cloudflare
```

Thu hoi token Cloudflare cu neu khong con dich vu nao su dung.
Nginx co the van chiem TCP/80 va TCP/443 cho website khac du da go vhost admin.
Can chu dong di chuyen cac website do hoac chon server rieng truoc khi cai Caddy;
bo cai khong tu dong dung nginx hay ghi de website khac.
