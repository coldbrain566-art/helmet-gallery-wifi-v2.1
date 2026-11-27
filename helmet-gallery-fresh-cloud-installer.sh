#!/bin/sh
# Helmet Gallery — Fresh Cloud-only OpenNDS FAS installer (OpenWrt 25.x / openNDS 10.3.x)
# Keeps network/Wi-Fi/guest bridge and manual ndsctl auth. Disables the old ThemeSpec portal.
set -eu
fail(){ echo "ERROR: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "Run as root."
[ -r /etc/openwrt_release ] || fail "OpenWrt not detected."
command -v uci >/dev/null 2>&1 || fail "uci missing."
command -v ndsctl >/dev/null 2>&1 || fail "OpenNDS not installed."
[ -f /etc/config/opennds ] || fail "OpenNDS config missing."
BASE_URL="${HG_SERVER_URL:-}"
ROUTER_KEY="${HG_ROUTER_API_KEY:-}"
FAS_KEY="${OPENNDS_FAS_KEY:-}"
[ -n "$BASE_URL" ] || { printf 'Cloud HTTPS URL: '; read BASE_URL; }
[ -n "$ROUTER_KEY" ] || { printf 'Router API Key: '; read ROUTER_KEY; }
[ -n "$FAS_KEY" ] || { printf 'OPENNDS_FAS_KEY (must match Render environment): '; read FAS_KEY; }
case "$BASE_URL" in https://*) ;; *) fail "Cloud URL must start https://";; esac
case "$ROUTER_KEY" in hg_*) ;; *) fail "Router API key format invalid.";; esac
[ "${#FAS_KEY}" -ge 32 ] || fail "FAS key must be at least 32 characters."
case "$FAS_KEY" in *[!A-Za-z0-9_-]*|'') fail "FAS key may contain only letters, numbers, _ and -.";; esac
need=""
command -v curl >/dev/null 2>&1 || need="$need curl"
command -v jsonfilter >/dev/null 2>&1 || need="$need jsonfilter"
if [ -n "$need" ]; then
  if command -v apk >/dev/null 2>&1; then apk update && apk add $need || fail "Could not install:$need"
  elif command -v opkg >/dev/null 2>&1; then opkg update && opkg install $need || fail "Could not install:$need"
  else fail "No OpenWrt package manager found; required:$need"; fi
fi
command -v curl >/dev/null 2>&1 || fail "curl unavailable."
command -v jsonfilter >/dev/null 2>&1 || fail "jsonfilter unavailable."
# Authenticate to Cloud and obtain the exact Router ID (no manual copy/paste).
PAYLOAD='{"model":"OpenWrt router","firmware":"OpenWrt","uptime":0}'
HTTP="$(curl -sS --connect-timeout 8 --max-time 15 -o /tmp/hg-fas-router.json -w '%{http_code}' -H "Authorization: Bearer $ROUTER_KEY" -H 'Content-Type: application/json' --data-binary "$PAYLOAD" "${BASE_URL%/}/api/router/v1/heartbeat" || true)"
[ "$HTTP" = 200 ] || fail "Cloud router key verification failed (HTTP $HTTP)."
ROUTER_ID="$(jsonfilter -i /tmp/hg-fas-router.json -e '@.router.router_id' 2>/dev/null || true)"
[ -n "$ROUTER_ID" ] || fail "Cloud did not return Router ID."
FAS_HOST="$(printf '%s' "$BASE_URL" | sed -E 's#^https://([^/]+).*$#\1#')"
[ -n "$FAS_HOST" ] || fail "Could not read Cloud hostname."
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="/root/helmet-gallery-fresh-cloud-backup-$STAMP"
mkdir -p "$BACKUP"
cp -p /etc/config/opennds "$BACKUP/opennds.config"
[ ! -f /usr/lib/opennds/custombinauth.sh ] || cp -p /usr/lib/opennds/custombinauth.sh "$BACKUP/custombinauth.sh"
[ ! -f /etc/helmet-router-connector.conf ] || cp -p /etc/helmet-router-connector.conf "$BACKUP/connector.conf"
[ ! -f /etc/helmet-vouchers/codes.db ] || cp -p /etc/helmet-vouchers/codes.db "$BACKUP/codes.db"
[ ! -f /usr/bin/helmet-voucher ] || cp -p /usr/bin/helmet-voucher "$BACKUP/helmet-voucher"
# Store connector credentials and FAS key with strict permissions.
cat > /etc/helmet-router-connector.conf <<CFG
HG_SERVER_URL='$BASE_URL'
HG_ROUTER_API_KEY='$ROUTER_KEY'
HG_INTERVAL_SECONDS='60'
OPENNDS_FAS_KEY='$FAS_KEY'
HG_ROUTER_ID='$ROUTER_ID'
CFG
chmod 600 /etc/helmet-router-connector.conf
# Cloud-only BinAuth: no local voucher fallback. Manual ndsctl auth remains independent.
mkdir -p /usr/lib/opennds
cat > /usr/lib/opennds/custombinauth.sh <<'BINAUTH'
#!/bin/sh
# Cloud FAS/Authmon has already authorized the client. This hook intentionally does not
# consult the retired local voucher database; manual ndsctl auth remains available.
action="${action:-$1}"
clientmac="${clientmac:-$2}"
logger -t helmet-cloud-binauth "action=$action mac=$clientmac"
return 0 2>/dev/null || exit 0
BINAUTH
chmod 700 /usr/lib/opennds/custombinauth.sh
# Install/refresh heartbeat connector (self-contained; no companion files needed).
cat > /usr/bin/helmet-router-connector <<'CONNECTOR'
#!/bin/sh
set -u
CONFIG=/etc/helmet-router-connector.conf
[ -r "$CONFIG" ] || { logger -t hg-router "Missing connector config"; exit 1; }
. "$CONFIG"
: "${HG_SERVER_URL:?HG_SERVER_URL missing}"
: "${HG_ROUTER_API_KEY:?HG_ROUTER_API_KEY missing}"
while :; do
  MODEL="$(ubus call system board 2>/dev/null | jsonfilter -e '@.model' 2>/dev/null || echo 'OpenWrt router')"
  FIRMWARE="$(sed -n "s/^DISTRIB_DESCRIPTION='\(.*\)'/\1/p" /etc/openwrt_release 2>/dev/null | head -n 1)"
  UPTIME="$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)"
  PAYLOAD="$(printf '{\"model\":\"%s\",\"firmware\":\"%s\",\"uptime\":%s}' "$(printf '%s' "$MODEL" | tr -cd '[:alnum:] .,_()/+-')" "$(printf '%s' "$FIRMWARE" | tr -cd '[:alnum:] .,_()/+-')" "${UPTIME:-0}")"
  if curl -sS --fail --connect-timeout 8 --max-time 15 -o /tmp/hg-router-response.json -H "Authorization: Bearer ${HG_ROUTER_API_KEY}" -H 'Content-Type: application/json' --data-binary "$PAYLOAD" "${HG_SERVER_URL%/}/api/router/v1/heartbeat" && grep -q '"success":true' /tmp/hg-router-response.json; then logger -t hg-router "Heartbeat accepted"; else logger -t hg-router "Heartbeat failed"; fi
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
# Switch OpenNDS away from the old ThemeSpec/portal and to remote HTTPS FAS level 4.
uci -q delete opennds.@opennds[0].themespec_path || true
uci -q delete opennds.@opennds[0].login_option_enabled || true
uci -q delete opennds.@opennds[0].fas_custom_variables_list || true
uci -q delete opennds.@opennds[0].fas_custom_images_list || true
uci set opennds.@opennds[0].gatewayname="Helmet Gallery $ROUTER_ID"
uci set opennds.@opennds[0].fasport='443'
uci set opennds.@opennds[0].fasremotefqdn="$FAS_HOST"
uci set opennds.@opennds[0].faspath='/nds/fas-hid-https'
uci set opennds.@opennds[0].fas_secure_enabled='4'
uci set opennds.@opennds[0].faskey="$FAS_KEY"
uci -q delete opennds.@opennds[0].fas_custom_parameters_list || true
uci add_list opennds.@opennds[0].fas_custom_parameters_list="router_id=$ROUTER_ID"
uci commit opennds
# Syntax and config validation before restarting service.
sh -n /usr/lib/opennds/custombinauth.sh || fail "BinAuth syntax check failed."
uci show opennds | grep -q "fas_secure_enabled='4'" || fail "FAS level 4 config not saved."
/etc/init.d/opennds restart || fail "OpenNDS restart failed; restore $BACKUP/opennds.config"
sleep 3
ndsctl status >/tmp/hg-fresh-opennds-status.txt 2>&1 || true
if grep -q 'FAS' /tmp/hg-fresh-opennds-status.txt; then
  echo "Fresh Cloud FAS configured. Router: $ROUTER_ID"
else
  echo "OpenNDS restarted. Verify status before opening guest access. Backup: $BACKUP"
fi
echo "Backup: $BACKUP"
echo "Old ThemeSpec portal is disabled; local voucher files are retained but not active."
echo "Rollback: cp $BACKUP/opennds.config /etc/config/opennds; cp $BACKUP/custombinauth.sh /usr/lib/opennds/custombinauth.sh; /etc/init.d/opennds restart"
