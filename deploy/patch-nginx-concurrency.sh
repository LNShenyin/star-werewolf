#!/bin/bash
# 并发优化配套的 nginx 调整：轮询接口改短连接 + 开启 gzip 压缩 JSON。
# 只改站点反代 include，改前留备份，改完先 nginx -t 再 reload。
set -e
CONF="${CONF:-/www/server/panel/vhost/nginx/extension/192.168.5.134/proxy.conf}"
NGINX_BIN="${NGINX_BIN:-/www/server/nginx/sbin/nginx}"

if [ ! -f "$CONF" ]; then
  echo "[patch-nginx] 找不到 $CONF"
  exit 1
fi

BAK="$CONF.bak.$(date +%Y%m%d%H%M%S)"
cp -a "$CONF" "$BAK"
echo "[patch-nginx] 备份到 $BAK"

# 心跳/轮询都是普通 HTTP 请求，不需要 upgrade 头；带 upgrade 会让 nginx 走长连接分支。
sed -i 's/proxy_set_header Connection "upgrade";/proxy_set_header Connection "";/' "$CONF"
sed -i 's/proxy_set_header Connection "Upgrade";/proxy_set_header Connection "";/' "$CONF"
sed -i '/proxy_set_header Upgrade/d' "$CONF"

if ! grep -q 'gzip_min_length' "$CONF"; then
  cat >> "$CONF" <<'EOF'
    gzip on;
    gzip_min_length 1024;
    gzip_comp_level 5;
    gzip_types application/json application/javascript text/javascript text/css text/plain image/svg+xml;
    gzip_vary on;
    gzip_proxied any;
EOF
  echo "[patch-nginx] 已追加 gzip 配置"
fi

"$NGINX_BIN" -t
"$NGINX_BIN" -s reload
echo "[patch-nginx] 完成，当前配置："
grep -E 'Connection|Upgrade|gzip' "$CONF" || true
