#!/bin/sh
# OpenWrt Hotspot Voucher Auto-Installer (GitHub + Render + Supabase)

set -e

# ==========================================
# CONFIGURATION (Egulo apnar moto change korun)
# ==========================================
GATEWAY_NAME="My-WiFi-Hotspot"
HOTSPOT_IFACE="br-lan"                          # Guest VLAN hole 'br-guest' din

# Mode: "themespec" (Router script -> Render API) athoba "remote_fas" (Direct Render FAS)
PORTAL_MODE="themespec"

# GitHub Raw URL (Jekhane apnar router-side voucher script/config rakha ase)
GITHUB_THEME_URL="https://raw.githubusercontent.com/USERNAME/REPO/main/openwrt/theme_voucher.sh"

# Render Server Settings (Remote FAS mode-er jonno ebong API call-er jonno)
RENDER_DOMAIN="your-app.onrender.com"
RENDER_FAS_PATH="/fas"                          # Remote FAS path
RENDER_FAS_KEY="CHANGE_THIS_SECRET_KEY"         # Render server-er FAS key

# Session & Timeout settings (Minutes)
SESSION_TIMEOUT="1440"                          # 1440 min = 24 hours default
PREAUTH_IDLE="30"
AUTH_IDLE="120"
# ==========================================

echo "========================================="
echo " OpenWrt Hotspot Voucher Installer"
echo "========================================="

# 1. Root Check
if [ "$(id -u)" -ne 0 ]; then
    echo "Error: Please run as root!"
    exit 1
fi

# 2. Flash Space Check (/overlay)
FREE_KB=$(df -k /overlay 2>/dev/null | awk 'NR==2 {print $4}')
if [ -n "$FREE_KB" ] && [ "$FREE_KB" -lt 2048 ]; then
    echo "Warning: Router-er free space khub kom (${FREE_KB} KB)."
    echo "TP-Link 4MB/8MB flash hole package install fail korte pare!"
    sleep 3
fi

# 3. Internet Connectivity Check
echo "[1/6] Checking internet connection..."
if ! ping -c 1 -W 3 1.1.1.1 >/dev/null 2>&1; then
    echo "Error: Router-e internet connection nei!"
    exit 1
fi

# 4. Package Manager Auto-Detect (apk vs opkg)
echo "[2/6] Detecting package manager & installing dependencies..."
if command -v apk >/dev/null 2>&1; then
    PKG_MGR="apk"
    apk update
    apk add opennds curl ca-bundle coreutils-base64
    if [ "$PORTAL_MODE" = "remote_fas" ]; then
        apk del dnsmasq || true
        apk add dnsmasq-full
    fi
elif command -v opkg >/dev/null 2>&1; then
    PKG_MGR="opkg"
    opkg update
    opkg install opennds curl ca-bundle coreutils-base64
    if [ "$PORTAL_MODE" = "remote_fas" ]; then
        opkg install ipset || true
        opkg remove dnsmasq || true
        opkg install dnsmasq-full
    fi
else
    echo "Error: Neither opkg nor apk found!"
    exit 1
fi

# 5. Download Router Code from GitHub (ThemeSpec Mode)
echo "[3/6] Configuring portal mode: $PORTAL_MODE..."
if [ "$PORTAL_MODE" = "themespec" ]; then
    mkdir -p /usr/lib/opennds
    echo "Downloading voucher script from GitHub..."
    curl -fsSL "$GITHUB_THEME_URL" -o /usr/lib/opennds/theme_voucher.sh
    chmod 744 /usr/lib/opennds/theme_voucher.sh

    uci set opennds.@opennds[0].login_option_enabled='3'
    uci set opennds.@opennds[0].themespec_path='/usr/lib/opennds/theme_voucher.sh'
else
    # Remote FAS Mode: Direct redirect to Render server
    uci set opennds.@opennds[0].login_option_enabled='0'
    uci set opennds.@opennds[0].fasport='443'
    uci set opennds.@opennds[0].fasremotefqdn="$RENDER_DOMAIN"
    uci set opennds.@opennds[0].faspath="$RENDER_FAS_PATH"
    uci set opennds.@opennds[0].faskey="$RENDER_FAS_KEY"
    uci set opennds.@opennds[0].fas_secure_enabled='3'

    # Walled Garden jate user login-er age Render page dekhte pay
    uci -q delete opennds.@opennds[0].walledgarden_fqdn_list || true
    uci add_list opennds.@opennds[0].walledgarden_fqdn_list="$RENDER_DOMAIN"
    uci -q delete opennds.@opennds[0].walledgarden_port_list || true
    uci add_list opennds.@opennds[0].walledgarden_port_list="443"
fi

# 6. Configure OpenNDS UCI Settings
echo "[4/6] Applying OpenNDS settings..."
uci set opennds.@opennds[0].enabled='1'
uci set opennds.@opennds[0].gatewayinterface="$HOTSPOT_IFACE"
uci set opennds.@opennds[0].gatewayname="$GATEWAY_NAME"
uci set opennds.@opennds[0].sessiontimeout="$SESSION_TIMEOUT"
uci set opennds.@opennds[0].preauthidletimeout="$PREAUTH_IDLE"
uci set opennds.@opennds[0].authidletimeout="$AUTH_IDLE"
uci set opennds.@opennds[0].fwhook_enabled='1'

# Ensure SSH & DNS/DHCP access is kept
uci commit opennds

# 7. Disable IPv6 on LAN so users cannot bypass Captive Portal
echo "[5/6] Disabling IPv6 RA/DHCPv6 on LAN to prevent portal bypass..."
uci set dhcp.lan.ra='disabled'
uci set dhcp.lan.dhcpv6='disabled'
uci commit dhcp
/etc/init.d/dnsmasq restart
/etc/init.d/odhcpd restart 2>/dev/null || true

# 8. Enable & Start OpenNDS
echo "[6/6] Starting OpenNDS Hotspot Service..."
/etc/init.d/opennds enable
/etc/init.d/opennds restart

echo "========================================="
echo " Setup Complete! Voucher System Active."
echo " Status check: ndsctl status"
echo " Logs check:   logread -e opennds"
echo "========================================="