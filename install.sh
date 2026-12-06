#!/bin/sh
# Helmet Gallery — Complete Fresh OpenWrt + Wi-Fi Guest Mode + Cloud FAS Level 4 Installer
# Ready for TP-Link Archer C6 v3.2 (OpenWrt 22.03 / 23.05 / 24.10 / 25.x)
set -eu

# ==========================================
# Wi-Fi & Guest Hotspot Settings (আপনার মতো পরিবর্তন করতে পারেন)
# ==========================================
ADMIN_SSID="adminhg"      # আপনার নিজের Wi-Fi নাম (পাসওয়ার্ড থাকবে, ভাউচার লাগবে না)
ADMIN_PASS="801010mR_9"          # নিজের Wi-Fi পাসওয়ার্ড (কমপক্ষে ৮ অক্ষর)
HOTSPOT_SSID="Helmet Gallery"  # কাস্টমারদের Guest Wi-Fi নাম (ওপেন/পাসওয়ার্ড ছাড়া)
HOTSPOT_IFACE="br-guest"
# ==========================================

fail(){ echo "ERROR: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "Run as root."
[ -r /etc/openwrt_release ] || fail "OpenWrt not detected."
command -v uci >/dev/null 2>&1 || fail "uci missing."

# ১. Cloud ও FAS Credentials নেওয়া (ইন্টারনেট/টার্মিনাল থেকে অথবা Environment variable থেকে)
BASE_URL="${HG_SERVER_URL:-}"
ROUTER_KEY="${HG_ROUTER_API_KEY:-}"
FAS_KEY="${OPENNDS_FAS_KEY:-}"

[ -n "$BASE_URL" ] || { printf 'Cloud HTTPS URL (e.g. https://your-app.onrender.com): '; read -r BASE_URL; }
[ -n "$ROUTER_KEY" ] || { printf 'Router API Key (starts with hg_): '; read -r ROUTER_KEY; }
[ -n "$FAS_KEY" ] || { printf 'OPENNDS_FAS_KEY (min 32 chars, must match Render env): '; read -r FAS_KEY; }

case "$BASE_URL" in https://*) ;; *) fail "Cloud URL must start https://";; esac
case "$ROUTER_KEY" in hg_*) ;; *) fail "Router API key format invalid (must start with hg_).";; esac
[ "${#FAS_KEY}" -ge 32 ] || fail "FAS key must be at least 32 characters."
case "$FAS_KEY" in *[!A-Za-z0-9_-]*|'') fail "FAS key may contain only letters, numbers, _ and -.";; esac

# ২. ইন্টারনেট চেক
echo "[1/7] Checking internet connection..."
ping -c 1 -W 3 1.1.1.1 >/dev/null 2>&1 || fail "Router-e internet nei! WAN port-e internet cable check korun."

# ৩. প্রয়োজনীয় প্যাকেজ অটো-ইনস্টল (opennds, curl, jsonfilter, ca-bundle, coreutils-base64)
echo "[2/7] Checking & installing required packages..."
need=""
command -v ndsctl >/dev/null 2>&1 || need="$need opennds"
command -v curl >/dev/null 2>&1 || need="$need curl"
command -v jsonfilter >/dev/null 2>&1 || need="$need jsonfilter"
[ -f /etc/ssl/certs/ca-certificates.crt ] || need="$need ca-bundle"
command -v base64 >/dev/null 2>&1 || need="$need coreutils-base64"

if [ -n "$need" ]; then
  if command -v apk >/dev/null 2>&1; then
    apk update && apk add $need || fail "Could not install:$need"
  elif command -v opkg >/dev/null 2>&1; then
    opkg update && opkg install $need || fail "Could not install:$need"
  else
    fail "No OpenWrt package manager (apk/opkg) found; required:$need"
  fi
fi

command -v ndsctl >/dev/null 2>&1 || fail "OpenNDS installation failed."
command -v curl >/dev/null 2>&1 || fail "curl unavailable."
command -v jsonfilter >/dev/null 2>&1 || fail "jsonfilter unavailable."
[ -f /etc/config/opennds ] || fail "OpenNDS config missing."

# ৪. Cloud-এ Router API Key ভেরিফাই ও Router ID সংগ্রহ
echo "[3/7] Authenticating router with Cloud server..."
PAYLOAD='{"model":"OpenWrt router","firmware":"OpenWrt","uptime":0}'
HTTP="$(curl -sS --connect-timeout 8 --max-time 15 -o /tmp/hg-fas-router.json -w '%{http_code}' -H "Authorization: Bearer $ROUTER_KEY" -H 'Content-Type: application/json' --data-binary "$PAYLOAD" "${BASE_URL%/}/api/router/v1/heartbeat" || true)"
[ "$HTTP" = 200 ] || fail "Cloud router key verification failed (HTTP $HTTP). Render server wakeup/key check korun."

ROUTER_ID="$(jsonfilter -i /tmp/hg-fas-router.json -e '@.router.router_id' 2>/dev/null || true)"
[ -n "$ROUTER_ID" ] || fail "Cloud did not return Router ID."
FAS_HOST="$(printf '%s' "$BASE_URL" | sed -E 's#^https://([^/]+).*$#\1#')"
[ -n "$FAS_HOST" ] || fail "Could not read Cloud hostname."
echo "Authenticated! Router ID: $ROUTER_ID"

# ৫. ব্যাকআপ তৈরি
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="/root/helmet-gallery-fresh-cloud-backup-$STAMP"
mkdir -p "$BACKUP"
cp -p /etc/config/opennds "$BACKUP/opennds.config"
[ ! -f /etc/config/wireless ] || cp -p /etc/config/wireless "$BACKUP/wireless.config"
[ ! -f /usr/lib/opennds/custombinauth.sh ] || cp -p /usr/lib/opennds/custombinauth.sh "$BACKUP/custombinauth.sh"
[ ! -f /etc/helmet-router-connector.conf ] || cp -p /etc/helmet-router-connector.conf "$BACKUP/connector.conf"
[ ! -f /etc/helmet-vouchers/codes.db ] || cp -p /etc/helmet-vouchers/codes.db "$BACKUP/codes.db"
[ ! -f /usr/bin/helmet-voucher ] || cp -p /usr/bin/helmet-voucher "$BACKUP/helmet-voucher"

# ৬. Wi-Fi অন করা, Admin Wi-Fi সিকিউর করা এবং Guest Hotspot Bridge (br-guest) তৈরি
echo "[4/7] Configuring Wi-Fi (2.4GHz & 5GHz) & Guest Hotspot ($HOTSPOT_IFACE)..."
if [ ! -f /etc/config/wireless ]; then
  wifi config || true
  sleep 1
fi

RADIOS="$(uci show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.=]*\)=wifi-device$/\1/p' || true)"
for radio in $RADIOS; do
  uci set wireless."$radio".disabled='0'
  uci set wireless."$radio".country='BD'
done

IFACES="$(uci show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.=]*\)=wifi-iface$/\1/p' || true)"
for iface in $IFACES; do
  NET_TYPE="$(uci -q get wireless."$iface".network || echo "lan")"
  if [ "$NET_TYPE" = "lan" ]; then
    uci set wireless."$iface".ssid="$ADMIN_SSID"
    uci set wireless."$iface".encryption='psk2'
    uci set wireless."$iface".key="$ADMIN_PASS"
    uci set wireless."$iface".disabled='0'
  fi
done

# Guest Bridge & Static IP (192.168.10.1/24)
uci -q delete network.guest_dev || true
uci set network.guest_dev='device'
uci set network.guest_dev.name="$HOTSPOT_IFACE"
uci set network.guest_dev.type='bridge'
uci set network.guest_dev.bridge_empty='1'

uci -q delete network.guest || true
uci set network.guest='interface'
uci set network.guest.proto='static'
uci set network.guest.device="$HOTSPOT_IFACE"
uci set network.guest.ipaddr='192.168.10.1'
uci set network.guest.netmask='255.255.255.0'
uci commit network

# Guest DHCP (IPv6 বন্ধ রাখা হয়েছে যাতে পোর্টাল বাইপাস না হয়)
uci -q delete dhcp.guest || true
uci set dhcp.guest='dhcp'
uci set dhcp.guest.interface='guest'
uci set dhcp.guest.start='50'
uci set dhcp.guest.limit='200'
uci set dhcp.guest.leasetime='1h'
uci set dhcp.guest.force='1'
uci set dhcp.guest.ra='disabled'
uci set dhcp.guest.dhcpv6='disabled'
uci commit dhcp

# প্রতিটি রেডিওতে Guest Wi-Fi SSID যোগ
for radio in $RADIOS; do
  uci -q delete wireless."guest_${radio}" || true
  uci set wireless."guest_${radio}"='wifi-iface'
  uci set wireless."guest_${radio}".device="$radio"
  uci set wireless."guest_${radio}".network='guest'
  uci set wireless."guest_${radio}".mode='ap'
  uci set wireless."guest_${radio}".ssid="$HOTSPOT_SSID"
  uci set wireless."guest_${radio}".encryption='none'
  uci set wireless."guest_${radio}".isolate='1'
  uci set wireless."guest_${radio}".disabled='0'
done
uci commit wireless

# Guest Firewall জোন (রাউটার অ্যাডমিন ব্লক + DNS/DHCP/OpenNDS এলাউ)
uci -q delete firewall.guest || true
uci set firewall.guest='zone'
uci set firewall.guest.name='guest'
uci add_list firewall.guest.network='guest'
uci set firewall.guest.input='REJECT'
uci set firewall.guest.output='ACCEPT'
uci set firewall.guest.forward='REJECT'

uci -q delete firewall.guest_wan || true
uci set firewall.guest_wan='forwarding'
uci set firewall.guest_wan.src='guest'
uci set firewall.guest_wan.dest='wan'

uci -q delete firewall.guest_dns || true
uci set firewall.guest_dns='rule'
uci set firewall.guest_dns.name='Allow-Guest-DNS'
uci set firewall.guest_dns.src='guest'
uci set firewall.guest_dns.dest_port='53'
uci add_list firewall.guest_dns.proto='tcp'
uci add_list firewall.guest_dns.proto='udp'
uci set firewall.guest_dns.target='ACCEPT'

uci -q delete firewall.guest_dhcp || true
uci set firewall.guest_dhcp='rule'
uci set firewall.guest_dhcp.name='Allow-Guest-DHCP'
uci set firewall.guest_dhcp.src='guest'
uci set firewall.guest_dhcp.dest_port='67'
uci set firewall.guest_dhcp.proto='udp'
uci set firewall.guest_dhcp.family='ipv4'
uci set firewall.guest_dhcp.target='ACCEPT'

uci -q delete firewall.guest_nds || true
uci set firewall.guest_nds='rule'
uci set firewall.guest_nds.name='Allow-Guest-OpenNDS'
uci set firewall.guest_nds.src='guest'
uci set firewall.guest_nds.dest_port='2050'
uci set firewall.guest_nds.proto='tcp'
uci set firewall.guest_nds.family='ipv4'
uci set firewall.guest_nds.target='ACCEPT'
uci commit firewall

/etc/init.d/network reload
/etc/init.d/firewall restart
/etc/init.d/dnsmasq restart
wifi reload || true
sleep 3

# ৭. Connector কনফিগ, BinAuth এবং Heartbeat সার্ভিস ইনস্টল
echo "[5/7] Installing Helmet Router Connector & BinAuth..."
cat > /etc/helmet-router-connector.conf <<CFG
HG_SERVER_URL='$BASE_URL'
HG_ROUTER_API_KEY='$ROUTER_KEY'
HG_INTERVAL_SECONDS='60'
OPENNDS_FAS_KEY='$FAS_KEY'
HG_ROUTER_ID='$ROUTER_ID'
CFG
chmod 600 /etc/helmet-router-connector.conf

mkdir -p /usr/lib/opennds
cat > /usr/lib/opennds/custombinauth.sh <<'BINAUTH'
#!/bin/sh
action="${action:-$1}"
clientmac="${clientmac:-$2}"
logger -t helmet-cloud-binauth "action=$action mac=$clientmac"
return 0 2>/dev/null || exit 0
BINAUTH
chmod 700 /usr/lib/opennds/custombinauth.sh

cat > /usr/bin/helmet-router-connector <<'CONNECTOR'
#!/bin/sh
set -u
CONFIG=/etc/helmet-router-connector.conf
[ -r "$CONFIG" ] || { logger -t hg-router "Missing connector config"; exit 1; }
. "$CONFIG"
: "${HG_SERVER_URL:?HG_SERVER_URL missing}"
: "${HG_ROUTER_API_KEY:?HG_ROUTER_API_KEY missing}"
while :; do
  MODEL="OpenWrt router"
  FIRMWARE="OpenWrt"
  UPTIME="$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)"
  case "$UPTIME" in ''|*[!0-9]*) UPTIME=0 ;; esac
  PAYLOAD="$(printf '{"model":"%s","firmware":"%s","uptime":%s}' "$MODEL" "$FIRMWARE" "$UPTIME")"
  if curl -sS --fail --connect-timeout 8 --max-time 15 -o /tmp/hg-router-response.json -H "Authorization: Bearer ${HG_ROUTER_API_KEY}" -H 'Content-Type: application/json' --data-binary "$PAYLOAD" "${HG_SERVER_URL%/}/api/router/v1/heartbeat" && grep -q '"success":true' /tmp/hg-router-response.json; then
    logger -t hg-router "Heartbeat accepted"
  else
    logger -t hg-router "Heartbeat failed"
  fi
  sleep "${HG_INTERVAL_SECONDS:-60}"
done
CONNECTOR

cat > /etc/init.d/helmet-router-connector <<'INIT'
#!/bin/sh /etc/rc.common
USE_PROCD=1
START=95
STOP=10
start_service() {
  procd_open_instance
  procd_set_param command /usr/bin/helmet-router-connector
  procd_set_param respawn 3600 5 5
  procd_set_param stdout 1
  procd_set_param stderr 1
  procd_close_instance
}
INIT
chmod 700 /usr/bin/helmet-router-connector
chmod 755 /etc/init.d/helmet-router-connector
/etc/init.d/helmet-router-connector enable
/etc/init.d/helmet-router-connector restart || /etc/init.d/helmet-router-connector start

# ৮. OpenNDS Cloud FAS Level 4 কনফিগার করা
echo "[6/7] Configuring OpenNDS (Cloud FAS Level 4 on $HOTSPOT_IFACE)..."
uci -q delete opennds.@opennds[0].themespec_path || true
uci -q delete opennds.@opennds[0].login_option_enabled || true
uci -q delete opennds.@opennds[0].fas_custom_variables_list || true
uci -q delete opennds.@opennds[0].fas_custom_images_list || true

uci set opennds.@opennds[0].enabled='1'
if grep -q "auto_run" /etc/config/opennds 2>/dev/null || opennds -v 2>&1 | grep -qE '1[1-9]\.'; then
  uci set opennds.@opennds[0].auto_run='1'
fi
uci set opennds.@opennds[0].gatewayinterface="$HOTSPOT_IFACE"
uci set opennds.@opennds[0].gatewayname="Helmet Gallery $ROUTER_ID"
uci set opennds.@opennds[0].fwhook_enabled='1'
uci set opennds.@opennds[0].fasport='443'
uci set opennds.@opennds[0].fasremotefqdn="$FAS_HOST"
uci set opennds.@opennds[0].faspath='/nds/fas-hid-https'
uci set opennds.@opennds[0].fas_secure_enabled='4'
uci set opennds.@opennds[0].faskey="$FAS_KEY"
uci -q delete opennds.@opennds[0].fas_custom_parameters_list || true
uci add_list opennds.@opennds[0].fas_custom_parameters_list="router_id=$ROUTER_ID"
uci commit opennds

sh -n /usr/lib/opennds/custombinauth.sh || fail "BinAuth syntax check failed."
uci show opennds | grep -q "fas_secure_enabled='4'" || fail "FAS level 4 config not saved."

# ৯. OpenNDS চালু ও ভেরিফাই
echo "[7/7] Enabling & starting OpenNDS..."
/etc/init.d/opennds enable
/etc/init.d/opennds restart || fail "OpenNDS restart failed; restore $BACKUP/opennds.config"
sleep 3
ndsctl status >/tmp/hg-fresh-opennds-status.txt 2>&1 || true

echo "================================================="
if grep -q 'FAS' /tmp/hg-fresh-opennds-status.txt; then
  echo " SUCCESS! Fresh Cloud FAS & Hotspot Active."
else
  echo " OpenNDS restarted. Check 'ndsctl status'."
fi
echo " Router ID   : $ROUTER_ID"
echo " Admin Wi-Fi : $ADMIN_SSID (Pass: $ADMIN_PASS)"
echo " Guest Wi-Fi : $HOTSPOT_SSID (Open Voucher Portal)"
echo " Backup      : $BACKUP"
echo "================================================="
