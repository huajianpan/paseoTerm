#!/bin/sh
# mesh CLI 冒烟：只读命令 + 一次真实 send + 一次真实 attach（会真发群消息）。
# 用法：./smoke.sh [目标peer，默认 @muse]
set -e
cd "$(dirname "$0")"
T="${1:-@muse}"
echo "== peers ==";        ./mesh peers
echo "== log -n 5 ==";     ./mesh log -n 5
echo "== tasks -n 5 ==";   ./mesh tasks -n 5
echo "== send ==";         ./mesh send "$T 只回复：好"
echo "== attach ==";       ./mesh attach ../attach-test.txt "$T" "CLI 冒烟附件：请确认收到"
echo "== log -n 5（复查） =="; ./mesh log -n 5
echo "SMOKE OK"
