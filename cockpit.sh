#!/usr/bin/env bash
# cockpit.sh · 驾驶舱启动器（Unix）
# 行为：解析主仓根 → 已有健康实例则 attach 并打开页面，否则后台启动服务后打开页面。
# 关闭：页面「关闭驾驶舱」按钮，或 node scripts/cockpit.mjs --stop
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

for candidate in \
  "$root_dir/scripts/cockpit.mjs" \
  "$root_dir/scripts/agentTeamWork/scripts/cockpit.mjs"; do
  if [ -f "$candidate" ]; then
    exec node "$candidate" --launch "$@"
  fi
done

echo "cockpit.mjs not found under $root_dir" >&2
exit 1
