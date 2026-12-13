#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统一 API 网关端到端验收（在公网地址上执行）。

覆盖：连通 / 七头注入与伪造头剥离 / 内部签名 / L1 令牌 / L2 服务签名 /
      限流 / 体积 / 统一错误码 / 默认拒绝。
"""
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

BASE = "http://8.138.246.181"
SECRETS = json.load(open(os.path.join(os.path.dirname(__file__), "configs", "secrets.json"),
                        encoding="utf-8"))
RESULT = []


def req(method, path, body=None, headers=None, timeout=20):
    h = dict(headers or {})
    data = None
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            h.setdefault("Content-Type", "application/json")
        else:
            data = body if isinstance(body, bytes) else body.encode()
    r = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            raw = resp.read()
            return resp.status, dict(resp.headers), raw
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def jbody(raw):
    try:
        return json.loads(raw.decode("utf-8", "ignore"))
    except Exception:
        return {}


def check(name, ok, detail=""):
    RESULT.append((name, ok, detail))
    print("%s  %-40s %s" % ("[PASS]" if ok else "[FAIL]", name, detail))
    return ok


def l2_headers(app_key, method, path, body, ts=None, nonce=None, secret=None,
               alg="HMAC-SHA256", sign_override=None):
    ts = str(ts if ts is not None else int(time.time()))
    nonce = nonce or str(uuid.uuid4())
    parsed = urllib.parse.urlsplit(path)
    query = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    query.sort(key=lambda kv: (kv[0], kv[1]))
    canonical_query = urllib.parse.urlencode(query)
    raw = body if isinstance(body, bytes) else (body or "").encode()
    canonical = "\n".join([
        app_key, ts, nonce, method.upper(), parsed.path,
        canonical_query, hashlib.sha256(raw).hexdigest(),
    ])
    key = secret or SECRETS["app_keys"][app_key]["secret"]
    sign = hmac.new(key.encode(), canonical.encode(), hashlib.sha256).hexdigest()
    return {
        "X-App-Key": app_key,
        "X-Timestamp": ts,
        "X-Nonce": nonce,
        "X-Sign-Alg": alg,
        "X-Signature": sign_override if sign_override is not None else sign,
    }


def main():
    print("=" * 78)
    print("统一 API 网关验收 ·", BASE)
    print("=" * 78)

    # ---------- A 连通 ----------
    st, _, raw = req("GET", "/")
    check("A1 公网首页 200", st == 200, "status=%d, title=%s" %
          (st, "警院论坛" if "警院论坛" in raw.decode("utf-8", "ignore") else "缺失"))
    check("A2 首页站名正确", "警院论坛" in raw.decode("utf-8", "ignore"))

    for p in ("/users/login", "/users/register", "/questions"):
        st, _, _ = req("GET", p)
        check("A3 页面 %s" % p, st == 200, "status=%d" % st)

    st, _, raw = req("GET", "/answer/api/v1/siteinfo")
    info = jbody(raw).get("data", {})
    check("A4 站点信息接口", st == 200 and info.get("general", {}).get("name") == "警院论坛",
          "name=%s" % info.get("general", {}).get("name"))

    # ---------- B 四个接入点 ----------
    st, _, raw = req("GET", "/api/v1/plaza/works/public")
    d = jbody(raw)
    check("B1 plaza 公开路由 → 上游", st == 200 and d.get("platform") == "plaza",
          "status=%d sign_valid=%s" % (st, d.get("sign_valid")))
    check("B2 上游验 X-Internal-Sign 通过", d.get("sign_valid") is True)
    check("B3 匿名身份", d.get("identity", {}).get("auth_mode") == "anonymous",
          "user_id=%r" % d.get("identity", {}).get("user_id"))

    st, _, raw = req("GET", "/api/v1/learning/auth/login")
    d = jbody(raw)
    check("B4 learning 白名单路由 → 上游", st == 200 and d.get("platform") == "learning")

    st, _, raw = req("GET", "/api/v1/forum/ping")
    check("B5 forum 前缀路由可达", st in (200, 404), "status=%d" % st)

    # ---------- C 防伪与 L1 ----------
    st, _, raw = req("GET", "/api/v1/plaza/works/public",
                     headers={"X-User-Id": "attacker", "X-User-Role": "admin",
                              "X-Internal-Sign": "forged"})
    d = jbody(raw)
    check("C1 伪造可信头被剥离", st == 200 and d.get("identity", {}).get("user_id") == "",
          "user_id=%r sign_valid=%s" % (d.get("identity", {}).get("user_id"), d.get("sign_valid")))

    st, _, raw = req("GET", "/api/v1/exam/ping")
    d = jbody(raw)
    check("C2 L1 缺令牌 → 401/40101", st == 401 and d.get("code") == 40101,
          "status=%d code=%s" % (st, d.get("code")))

    st, _, raw = req("POST", "/answer/api/v1/user/login/email",
                     {"e_mail": "admin@jspi.edu.cn", "pass": "Admin@12345"})
    token = jbody(raw).get("data", {}).get("access_token")
    check("C3 经网关登录取得令牌", st == 200 and bool(token), "status=%d" % st)

    if token:
        st, _, raw = req("GET", "/api/v1/exam/ping", headers={"Authorization": "Bearer " + token})
        d = jbody(raw)
        check("C4 L1 有效令牌 → 上游", st == 200 and d.get("platform") == "exam",
              "status=%d" % st)
        check("C5 注入 user 身份且签名有效",
              d.get("identity", {}).get("auth_mode") == "user" and d.get("sign_valid") is True,
              "uid=%s role=%s" % (d.get("identity", {}).get("user_id"),
                                  d.get("identity", {}).get("user_role")))

        st, _, raw = req("GET", "/api/v1/workshop/ping", headers={"Authorization": "Bearer " + token})
        d = jbody(raw)
        check("C6 workshop 链路", st == 200 and d.get("sign_valid") is True, "status=%d" % st)

        st, _, raw = req("GET", "/api/v1/learning/progress", headers={"Authorization": "Bearer " + token})
        d = jbody(raw)
        check("C7 learning 链路", st == 200 and d.get("sign_valid") is True, "status=%d" % st)

        st, _, raw = req("GET", "/api/v1/plaza/works", headers={"Authorization": "Bearer " + token})
        d = jbody(raw)
        check("C8 plaza 用户态链路", st == 200 and d.get("sign_valid") is True, "status=%d" % st)

    st, _, raw = req("GET", "/api/v1/exam/ping",
                     headers={"Authorization": "Bearer aaa.bbb.ccc"})
    d = jbody(raw)
    check("C9 无效令牌被拒", st == 401 and d.get("code") in (40103, 40104),
          "status=%d code=%s" % (st, d.get("code")))

    # ---------- D L2 服务签名 ----------
    path = "/api/v1/learning/internal/ping?b=2&a=1"
    body = json.dumps({"courseId": "C001"}, separators=(",", ":"))
    h = l2_headers("jy-exam-svc", "POST", path, body)
    st, _, raw = req("POST", path, body, headers=h)
    d = jbody(raw)
    check("D1 L2 正确签名 → 上游", st == 200 and d.get("sign_valid") is True,
          "status=%d mode=%s" % (st, d.get("identity", {}).get("auth_mode")))
    check("D2 注入 service 身份", d.get("identity", {}).get("auth_mode") == "service")

    bad = dict(h)
    bad["X-Signature"] = "0" * 64
    st, _, raw = req("POST", path, body, headers=bad)
    check("D3 篡改签名 → 401/40105", st == 401 and jbody(raw).get("code") == 40105,
          "status=%d code=%s" % (st, jbody(raw).get("code")))

    st, _, raw = req("POST", path, body, headers=h)
    check("D4 nonce 重放 → 401/40107", st == 401 and jbody(raw).get("code") == 40107,
          "status=%d code=%s" % (st, jbody(raw).get("code")))

    h2 = l2_headers("jy-exam-svc", "POST", path, body, ts=int(time.time()) - 3600)
    st, _, raw = req("POST", path, body, headers=h2)
    check("D5 时间戳超窗 → 401/40106", st == 401 and jbody(raw).get("code") == 40106,
          "status=%d" % st)

    h3 = l2_headers("no-such-app", "POST", path, body, secret=SECRETS["app_keys"]["jy-exam-svc"]["secret"])
    st, _, raw = req("POST", path, body, headers=h3)
    check("D6 未知 AppKey → 401/40108", st == 401 and jbody(raw).get("code") == 40108,
          "status=%d" % st)

    h4 = dict(h)
    del h4["X-Nonce"]
    st, _, raw = req("POST", path, body, headers=h4)
    check("D7 缺签名头 → 401/40105", st == 401 and jbody(raw).get("code") == 40105,
          "status=%d" % st)

    # ---------- E 治理 ----------
    st, _, raw = req("GET", "/api/v1/unregistered/svc")
    d = jbody(raw)
    check("E1 未登记 API 路由 → JSON 40300", st == 403 and d.get("code") == 40300,
          "status=%d body=%s" % (st, str(d)[:70]))

    big = b"x" * (2 * 1024 * 1024 + 100)
    st, _, raw = req("POST", "/api/v1/plaza/works/public", big)
    d = jbody(raw)
    check("E2 请求体超限 → 413", st == 413,
          "status=%d code=%s" % (st, d.get("code")))

    st, _, raw = req("GET", "/__gw/healthcheck")
    check("E3 管理面公网被拒", st == 403, "status=%d" % st)

    # ---------- F 限流（放最后，避免影响前面用例） ----------
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=32) as ex:
        codes = list(ex.map(lambda i: req("GET", "/?rl=%d" % i)[0], range(120)))
    n429 = codes.count(429)
    check("F1 60 QPS/IP 限流生效", n429 > 0,
          "120 并发请求中 429 次数=%d, 200 次数=%d" % (n429, codes.count(200)))

    print("\n" + "=" * 78)
    p = sum(1 for _, ok, _ in RESULT if ok)
    print("结果：%d/%d 通过" % (p, len(RESULT)))
    fails = [n for n, ok, _ in RESULT if not ok]
    if fails:
        print("未通过：", "; ".join(fails))
    print("=" * 78)
    return 0 if p == len(RESULT) else 1


if __name__ == "__main__":
    sys.exit(main())
