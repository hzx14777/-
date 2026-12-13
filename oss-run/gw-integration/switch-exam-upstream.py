#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把统一 API 网关的 exam 上游从「本机桩服务」切换到「真实考试平台 BFF」。

在【网关服务器 8.138.246.181】上以 root 执行。依据部署报告 §6 遗留 #1：
    「平台方部署后修改 routes.py 的 upstream 节点，重跑 verify_gateway.py」
本脚本不改 routes.py 文本（避免格式差异导致误改），而是通过 APISIX Admin API
对三条 exam 路由做 GET → 改 upstream.nodes → PUT，幂等且可回滚。

    # 1) 先看现状
    python3 switch-exam-upstream.py --list
    # 2) 预演
    python3 switch-exam-upstream.py --target 8.134.60.240:80 --dry-run
    # 3) 切换（自动备份原路由到 /root/gw-deploy/configs/backup/）
    python3 switch-exam-upstream.py --target 8.134.60.240:80
    # 4) 回滚到桩
    python3 switch-exam-upstream.py --revert

前提（缺一不可）：
  * 考试平台 BFF 已按 gw.env.example 配好 YJ_GATEWAY_SIGN_SECRET 并重启；
    否则网关注入的 X-Internal-Sign 无人能验，C5 会失败。
  * 8.134.60.240:80 的 nginx 已按 nginx-exam-upstream.conf 放行网关来源；
    路径不重写，/api/v1/exam/* 原样透传到 127.0.0.1:8090。
  * 两机安全组互通（网关出方向 → 考试平台入方向 80）。
"""
import argparse
import copy
import datetime
import json
import os
import sys
import urllib.error
import urllib.request

ADMIN = "http://127.0.0.1:9180"
ROUTE_IDS = ["exam-internal", "exam-reports", "exam-api"]
STUB_NODE = "127.0.0.1:8090"
DEFAULT_SECRETS = "/etc/jingyuan-gateway/secrets.json"
BACKUP_DIR = "/root/gw-deploy/configs/backup"


def admin_key(args):
    if args.admin_key:
        return args.admin_key
    if os.path.exists(args.secrets):
        with open(args.secrets, encoding="utf-8") as f:
            data = json.load(f)
        for k in ("admin_key", "adminKey", "apisix_admin_key"):
            if data.get(k):
                return data[k]
    raise SystemExit("[ERROR] 找不到 Admin Key，用 --admin-key 指定，或确认 %s 存在" % args.secrets)


def call(method, url, key, payload=None, timeout=10):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        url, data=data, method=method,
        headers={"X-API-KEY": key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "ignore")
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "ignore")
    except Exception as e:
        return 0, str(e)


def get_route(key, rid):
    st, body = call("GET", "%s/apisix/admin/routes/%s" % (ADMIN, rid), key)
    if st != 200 or not isinstance(body, dict):
        raise SystemExit("[ERROR] 读取路由 %s 失败：HTTP %s %s" % (rid, st, str(body)[:200]))
    return body.get("value", body)


def nodes_of(route):
    return route.get("upstream", {}).get("nodes", {})


def backup(routes):
    os.makedirs(BACKUP_DIR, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    p = os.path.join(BACKUP_DIR, "exam-routes-%s.json" % stamp)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(routes, f, ensure_ascii=False, indent=2)
    os.chmod(p, 0o600)
    print("[BACKUP] 原路由已备份 -> %s" % p)


def main():
    ap = argparse.ArgumentParser(description="切换 APISIX exam 上游到真实 BFF")
    ap.add_argument("--target", help="真实 BFF 地址，如 8.134.60.240:80")
    ap.add_argument("--revert", action="store_true", help="回滚到本机桩 %s" % STUB_NODE)
    ap.add_argument("--dry-run", action="store_true", help="只打印变更计划，不写")
    ap.add_argument("--list", action="store_true", help="只列出三条 exam 路由当前上游")
    ap.add_argument("--secrets", default=DEFAULT_SECRETS)
    ap.add_argument("--admin-key", default="")
    ap.add_argument("--weight", type=int, default=1)
    args = ap.parse_args()

    key = admin_key(args)
    routes = {rid: get_route(key, rid) for rid in ROUTE_IDS}

    print("=" * 72)
    print("统一 API 网关 · exam 上游切换")
    print("=" * 72)
    for rid, r in routes.items():
        print("  %-16s nodes=%s  timeout=%ss" % (
            rid, json.dumps(nodes_of(r), ensure_ascii=False),
            json.dumps(r.get("upstream", {}).get("timeout", {}), ensure_ascii=False)))
    if args.list:
        return 0

    if not args.revert and not args.target:
        raise SystemExit("[ERROR] 需要 --target 或 --revert")
    target = STUB_NODE if args.revert else args.target
    if ":" not in target:
        raise SystemExit("[ERROR] --target 必须带端口，例如 8.134.60.240:80")

    print("\n目标上游: %s（权重 %d）" % (target, args.weight))
    changed = []
    for rid, r in routes.items():
        old = nodes_of(r)
        if list(old.keys()) == [target] and old.get(target) == args.weight:
            print("  [SKIP] %-16s 已是目标上游" % rid)
            continue
        new = copy.deepcopy(r)
        new.setdefault("upstream", {})["nodes"] = {target: args.weight}
        for k in ("create_time", "update_time"):
            new.pop(k, None)
        changed.append((rid, old, new))

    if not changed:
        print("无需变更。")
        return 0
    if args.dry_run:
        for rid, old, _ in changed:
            print("  [PLAN] %-16s %s -> %s" % (rid, json.dumps(old, ensure_ascii=False), target))
        print("[dry-run] 未写入。去掉 --dry-run 后正式执行。")
        return 0

    backup({rid: r for rid, r in routes.items()})
    for rid, old, new in changed:
        st, body = call("PUT", "%s/apisix/admin/routes/%s" % (ADMIN, rid), key, new)
        ok = 200 <= st < 300
        print("  [%s] %-16s HTTP %s" % ("OK" if ok else "FAIL", rid, st))
        if not ok:
            print("        响应: %s" % str(body)[:300])
            return 1
    # 回读校验
    print("\n回读校验：")
    all_ok = True
    for rid in ROUTE_IDS:
        cur = nodes_of(get_route(key, rid))
        good = list(cur.keys()) == [target]
        all_ok &= good
        print("  [%s] %-16s nodes=%s" % ("OK" if good else "FAIL", rid, json.dumps(cur, ensure_ascii=False)))
    print("\n下一步：在任意公网机器执行 verify_gateway.py（31 条）与 verify-exam-gateway.js --online。")
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
