#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统一登录平台 · 网关路由注册（在网关服务器本机执行）

    python3 gw_sso_route.py              # 幂等注册/更新 /sso/* 路由
    python3 gw_sso_route.py --status     # 查看当前路由
    python3 gw_sso_route.py --remove     # 摘除路由（数据保留）

设计要点：
  * /sso/* 是浏览器可达的登录门户，因此**不挂 L2 签名插件**；
    服务间接口（/sso/svc/*）由 sso 服务自身校验 L2 五头 HMAC。
  * 入口处剥离外部伪造的 X-User-* / X-Internal-Sign，登录门户绝不信任入站身份头。
  * 优先级高于 forum-root（/*），确保不会被论坛兜底路由吃掉。
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROUTE_ID = "jy-sso-api"
ROUTE_NAME = "jy-sso-api"
PRIORITY = 2600
UPSTREAM_NODE = os.environ.get("SSO_UPSTREAM", "127.0.0.1:9100")
ADMIN_BASE = os.environ.get("APISIX_ADMIN", "http://127.0.0.1:9180/apisix/admin")
KEY_CANDIDATES = [
    os.environ.get("APISIX_ADMIN_KEY", ""),
    "/etc/jingyuan-gateway/apisix-admin.key",
    "/root/gw-deploy/configs/apisix-admin.key",
]

STRIP_HEADERS = ["X-User-Id", "X-User-Role", "X-Client-Id", "X-Token-Exp",
                 "X-Auth-Mode", "X-Internal-Sign", "X-Request-Id"]


def admin_key():
    for p in KEY_CANDIDATES:
        if p and os.path.isfile(p):
            with open(p, "r", encoding="utf-8") as fh:
                v = fh.read().strip()
            if v:
                return v
    # 兜底：从 APISIX config.yaml 抓 admin_key
    for p in ("/usr/local/apisix/conf/config.yaml", "/etc/apisix/config.yaml"):
        if os.path.isfile(p):
            try:
                out = subprocess.run(["grep", "-A3", "admin_key", p], stdout=subprocess.PIPE)
                for line in out.stdout.decode("utf-8", "replace").splitlines():
                    if "key:" in line:
                        return line.split("key:", 1)[1].strip().strip('"').strip("'")
            except Exception:  # noqa: BLE001
                pass
    raise SystemExit("找不到 APISIX admin key：请设置 APISIX_ADMIN_KEY 环境变量")


def call(method, path, payload=None):
    url = ADMIN_BASE.rstrip("/") + path
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("X-API-KEY", admin_key())
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.getcode(), json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def route_payload():
    return {
        "name": ROUTE_NAME,
        "desc": "统一登录平台（门户 + 单点登录票据）；服务间接口自带 L2 验签",
        "uri": "/sso/*",
        "priority": PRIORITY,
        "methods": ["GET", "POST", "OPTIONS"],
        "labels": {"owner": "identity", "component": "sso"},
        "plugins": {
            # 防伪：登录门户不得信任任何入站身份头
            "proxy-rewrite": {"headers": {"remove": STRIP_HEADERS}},
            # 登录页与票据接口的粗粒度保护，细粒度在服务内（按 IP 记失败次数）
            "limit-count": {
                "count": 600, "time_window": 60,
                "rejected_code": 429, "key_type": "var",
                "key": "remote_addr", "policy": "local",
            },
        },
        "upstream": {
            "type": "roundrobin",
            "scheme": "http",
            "nodes": {UPSTREAM_NODE: 1},
            "timeout": {"connect": 3, "send": 10, "read": 15},
        },
    }


def show_status():
    code, body = call("GET", "/routes")
    if code != 200:
        print("读取路由失败：%s %s" % (code, body))
        return 1
    items = (body or {}).get("list") or (body or {}).get("node", {}).get("nodes", [])
    found = False
    for it in items:
        val = it.get("value") or it
        if val.get("id") == ROUTE_ID or val.get("name") == ROUTE_NAME:
            found = True
            print(json.dumps(val, ensure_ascii=False, indent=2))
    if not found:
        print("路由 %s 未注册" % ROUTE_ID)
        return 1
    return 0


def main(argv):
    if "--status" in argv:
        return show_status()
    if "--remove" in argv:
        code, body = call("DELETE", "/routes/%s" % ROUTE_ID)
        print("删除 %s → %s %s" % (ROUTE_ID, code, str(body)[:200]))
        return 0 if code in (200, 201, 204, 404) else 1
    payload = route_payload()
    code, body = call("PUT", "/routes/%s" % ROUTE_ID, payload)
    print("注册 %s → %s" % (ROUTE_ID, code))
    if code not in (200, 201):
        print(str(body)[:500])
        return 1
    print(json.dumps({k: payload[k] for k in ("uri", "priority", "upstream")}, ensure_ascii=False, indent=2))
    print("上游 %s ；外部访问 http://<网关>/sso/login" % UPSTREAM_NODE)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
