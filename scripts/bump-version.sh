#!/bin/sh
# ติดเลขเวอร์ชันให้ไฟล์ JS/CSS ทุกครั้งก่อน publish
# GitHub Pages ให้เบราว์เซอร์จำไฟล์ไว้ 10 นาที — ถ้าไม่เปลี่ยนเลข เครื่องอาจโหลดไฟล์เก่าปนไฟล์ใหม่จนพัง
set -e
cd "$(dirname "$0")/../public"
V=$(date +%Y%m%d%H%M)
# index.html: style.css / app.js · app.js: backend.js / printer.js · backend.js: config.js / promptpay.js
sed -i '' -E "s#(href=\"style\.css|src=\"app\.js)(\?v=[0-9]+)?\"#\1?v=$V\"#g" index.html
sed -i '' -E "s#'\./(backend|printer|config|promptpay)\.js(\?v=[0-9]+)?'#'./\1.js?v=$V'#g" app.js backend.js
echo "version $V"
grep -ho "[a-z]*\.\(js\|css\)?v=[0-9]*" index.html app.js backend.js | sort -u
