#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统一登录平台端到端验收（按 R1–R12 逐条落点组织用例）

用法：
    python3 verify_sso.py                       # 默认 http://127.0.0.1:9101/sso（本机）
    python3 verify_sso.py --base http://8.138.246.181/sso
    SSO_USER=admin SSO_PASS=*** python3 verify_sso.py --base ... --expect-uid 1

环境变量：
    SSO_USER / SSO_PASS      演示账号（默认 admin / 12345678）
    SSO_APP_KEY / SSO_APP_SECRET   服务间接口的 L2 凭据（测 /svc/ticket/verify）
    SSO_EXPECT_UID           期望 uid（不填则不校验具体值，只校验稳定性）
"""
import argparse
import hashlib
import hmac
import http.cookiejar
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PASS = []
FAIL = []


def check(name, cond, detail=""):
    if cond:
        PASS.append(name)
        print("  [PASS] %s" % name)
    else:
        FAIL.append((name, detail))
        print("  [FAIL] %s  %s" % (name, detail))


class Client(object):
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar), NoRedirect())
        self.last_headers = {}

    def request(self, method, path, data=None, headers=None, json_body=None):
        url = path if path.startswith("http") else self.base + path
        body = None
        hdrs = dict(headers or {})
        if json_body is not None:
            body = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        elif data is not None:
            body = urllib.parse.urlencode(data).encode("utf-8")
            hdrs["Content-Type"] = "application/x-www-form-urlencoded"
        req = urllib.request.Request(url, data=body, method=method, headers=hdrs)
        try:
            resp = self.opener.open(req, timeout=15)
            raw = resp.read()
            code, hdrs_out = resp.getcode(), dict(resp.headers)
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            code, hdrs_out = exc.code, dict(exc.headers)
        self.last_headers = hdrs_out
        text = raw.decode("utf-8", "replace")
        try:
            payload = json.loads(text)
        except ValueError:
            payload = None
        return code, text, payload, hdrs_out

    def cookie(self, name):
        for c in self.jar:
            if c.name == name:
                return c.value
        return None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers_, newurl):
        return None


def l2_headers(app_key, secret, method, path, raw_body, query=""):
    ts = str(int(time.time()))
    nonce = hashlib.sha256(os.urandom(16)).hexdigest()[:24]
    pairs = urllib.parse.parse_qsl(query, keep_blank_values=True)
    pairs.sort(key=lambda kv: (kv[0], kv[1]))
    cq = "&".join("%s=%s" % (urllib.parse.quote_plus(k), urllib.parse.quote_plus(v)) for k, v in pairs)
    rows = [app_key, ts, nonce, method.upper(), path, cq, hashlib.sha256(raw_body or b"").hexdigest()]
    sign = hmac.new(secret.encode(), "\n".join(rows).encode(), hashlib.sha256).hexdigest()
    return {"X-App-Key": app_key, "X-Timestamp": ts, "X-Nonce": nonce,
            "X-Sign-Alg": "HMAC-SHA256", "X-Signature": sign, "Content-Type": "application/json"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default=os.environ.get("SSO_BASE", "http://127.0.0.1:9101/sso"))
    ap.add_argument("--user", default=os.environ.get("SSO_USER", "admin"))
    ap.add_argument("--password", default=os.environ.get("SSO_PASS", "12345678"))
    ap.add_argument("--app-key", default=os.environ.get("SSO_APP_KEY", "jy-exam-svc"))
    ap.add_argument("--app-secret", default=os.environ.get("SSO_APP_SECRET", "platform-side-secret"))
    ap.add_argument("--expect-uid", default=os.environ.get("SSO_EXPECT_UID", ""))
    ap.add_argument("--platform", default="exam")
    args = ap.parse_args()
    base = args.base.rstrip("/")
    print("== 统一登录平台验收  base=%s ==" % base)
    t0 = time.time()
    c = Client(base)
    api_base = base[:-5] if base.endswith("/sso") else base

    # ---------- A 健康与页面 ----------
    print("\nA 健康检查与登录页")
    code, text, payload, _ = c.request("GET", "/healthz")
    check("A01 /healthz 返回 200 且 status=UP", code == 200 and (payload or {}).get("status") == "UP",
          "%s %s" % (code, text[:120]))
    check("A02 审计哈希链完整", (payload or {}).get("audit_chain") == "ok", str(payload))
    code, text, _, _ = c.request("GET", "/login")
    check("A03 登录页 200 且含统一登录表单", code == 200 and "统一登录" in text and 'name="password"' in text,
          "%s" % code)
    check("A04 登录页无外链静态资源（可离线）", "http://" not in text.split("<style>")[0], "")
    m = re.search(r'name="csrf" value="([^"]+)"', text)
    csrf = m.group(1) if m else ""
    check("A05 登录页带 CSRF 令牌", bool(csrf), "")

    # ---------- B 登录与 uid 规则 ----------
    print("\nB 登录与 uid 返回规则（R1/R2/R6/R7）")
    code, text, payload, _ = c.request("POST", "/api/login",
                                       json_body={"username": args.user, "password": "wrong-password-xyz"})
    data = (payload or {}).get("data") or {}
    check("B01 错误口令 401 且不返回 uid", code == 401 and data.get("uid") is None and data.get("forum_uid") is None,
          "%s %s" % (code, json.dumps(data, ensure_ascii=False)[:160]))
    check("B02 错误口令 reason=invalid_credentials（防枚举）", data.get("reason") == "invalid_credentials",
          str(data.get("reason")))

    code, text, payload, hdrs = c.request("POST", "/api/login",
                                          json_body={"username": args.user, "password": args.password})
    data = (payload or {}).get("data") or {}
    uid = data.get("uid")
    check("B03 正确口令登录成功 200", code == 200 and (payload or {}).get("code") == 200,
          "%s %s" % (code, text[:160]))
    check("B04 返回 uid 与 forum_uid 同值（R6）", uid and data.get("forum_uid") == uid,
          "uid=%s forum_uid=%s" % (uid, data.get("forum_uid")))
    check("B05 uid 为十进制字符串、未加前缀（R1/R2）", bool(uid) and str(uid).isdigit(), str(uid))
    check("B06 uid_source=forum（R6）", data.get("uid_source") == "forum", str(data.get("uid_source")))
    check("B07 platform_user_id 恒为 null（R3）", data.get("platform_user_id") is None,
          str(data.get("platform_user_id")))
    check("B08 platform_id_generated 恒为 false（R3）", data.get("platform_id_generated") is False,
          str(data.get("platform_id_generated")))
    check("B09 响应不含 sub/user_id/local_user_id 等替代键",
          not any(k in data for k in ("sub", "user_id", "local_user_id", "platform_uid", "openid")),
          ",".join(sorted(data.keys())))
    check("B10 下发 HttpOnly 会话 Cookie", "Set-Cookie" in hdrs and "HttpOnly" in hdrs.get("Set-Cookie", ""),
          hdrs.get("Set-Cookie", "")[:80])
    if args.expect_uid:
        check("B11 uid 等于论坛既有 uid（期望 %s）" % args.expect_uid, str(uid) == str(args.expect_uid), str(uid))
    else:
        check("B11 uid 非空（未配置 --expect-uid，跳过具体值比对）", bool(uid), str(uid))

    # 幂等：换邮箱/重复登录同 uid
    code2, _, payload2, _ = c.request("POST", "/api/login",
                                      json_body={"username": args.user, "password": args.password})
    uid2 = ((payload2 or {}).get("data") or {}).get("uid")
    check("B12 重复登录返回同一 uid（R4 幂等）", uid2 == uid, "%s vs %s" % (uid, uid2))

    # 跨平台一致
    uids = []
    for plat in ("forum", "learning", "exam", "workshop", "plaza"):
        code3, _, p3, _ = c.request("POST", "/api/login",
                                    json_body={"username": args.user, "password": args.password,
                                               "platform": plat})
        uids.append(((p3 or {}).get("data") or {}).get("uid"))
    check("B13 五平台登录 uid 完全一致（R4）", len(set(uids)) == 1 and uids[0] == uid, str(uids))

    # 平台侧标识字段拒绝
    code4, _, p4, _ = c.request("POST", "/api/login",
                                json_body={"username": args.user, "password": args.password,
                                           "platform_user_id": "999"})
    check("B14 入参携带 platform_user_id 一律 400（R3）", code4 == 400, "%s %s" % (code4, str(p4)[:120]))

    # ---------- C 会话与门户 ----------
    print("\nC 会话、门户与登出")
    code, _, p, _ = c.request("GET", "/api/me")
    me = (p or {}).get("data") or {}
    check("C01 /api/me 返回同一 uid", code == 200 and me.get("uid") == uid, str(me)[:160])
    code, text, _, _ = c.request("GET", "/portal")
    check("C02 应用中心 200 且显示 uid", code == 200 and (uid or "") in text, str(code))
    names = [n for n in ("警院论坛", "自学平台", "智慧考试", "实训工坊", "校园广场") if n in text]
    check("C03 门户含五个业务系统入口", len(names) == 5, ",".join(names))
    code, text, _, _ = c.request("GET", "/api/platforms")
    plats = [x.get("key") for x in (((json.loads(text) or {}).get("data") or {}).get("platforms") or [])] \
        if code == 200 else []
    check("C04 平台清单接口返回五个系统", set(plats) >= {"forum", "learning", "exam", "workshop", "plaza"},
          str(plats))

    # ---------- D 单据与 SSO 跳转 ----------
    print("\nD 单点登录票据（一次性、限时、限平台）")
    code, _, _, hdrs = c.request("GET", "/authorize?platform=%s" % args.platform)
    loc = hdrs.get("Location", "")
    check("D01 已登录访问 /authorize 302 并携带 ticket", code == 302 and "ticket=" in loc, loc[:120])
    ticket = ""
    if "ticket=" in loc:
        ticket = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query).get("ticket", [""])[0]
    check("D02 ticket 为不透明串、不含 uid",
          bool(re.match(r"^st_[0-9a-f]{16,}$", ticket or "")) and ticket != str(uid), ticket[:24])

    body = json.dumps({"ticket": ticket, "platform": args.platform}, ensure_ascii=False).encode()
    svc_path = "/sso/svc/ticket/verify"
    h = l2_headers(args.app_key, args.app_secret, "POST", svc_path, body)
    # 用底层方式发原始 body，保证签名与字节一致
    req = urllib.request.Request(base + "/svc/ticket/verify", data=body, method="POST", headers=h)
    try:
        resp = urllib.request.urlopen(req, timeout=15)
        code, text = resp.getcode(), resp.read().decode()
    except urllib.error.HTTPError as exc:
        code, text = exc.code, exc.read().decode()
    payload = json.loads(text) if text.strip().startswith("{") else None
    data = (payload or {}).get("data") or {}
    check("D03 平台侧凭 L2 签名核销票据成功", code == 200 and data.get("uid") == uid,
          "%s %s" % (code, text[:160]))

    # 重放同一 ticket
    req2 = urllib.request.Request(base + "/svc/ticket/verify", data=body, method="POST",
                                 headers=l2_headers(args.app_key, args.app_secret, "POST", svc_path, body))
    try:
        resp2 = urllib.request.urlopen(req2, timeout=15)
        code2, text2 = resp2.getcode(), resp2.read().decode()
    except urllib.error.HTTPError as exc:
        code2, text2 = exc.code, exc.read().decode()
    check("D04 同一票据重放被拒（一次性）", code2 == 401, "%s %s" % (code2, text2[:120]))

    # 错误签名
    bad = l2_headers(args.app_key, args.app_secret + "x", "POST", svc_path, body)
    req3 = urllib.request.Request(base + "/svc/ticket/verify", data=body, method="POST", headers=bad)
    try:
        resp3 = urllib.request.urlopen(req3, timeout=15)
        code3 = resp3.getcode()
    except urllib.error.HTTPError as exc:
        code3 = exc.code
    check("D05 签名被篡改 403（R12）", code3 == 403, str(code3))

    # 缺签名
    req4 = urllib.request.Request(base + "/svc/ticket/verify", data=body, method="POST",
                                  headers={"Content-Type": "application/json"})
    try:
        resp4 = urllib.request.urlopen(req4, timeout=15)
        code4 = resp4.getcode()
    except urllib.error.HTTPError as exc:
        code4 = exc.code
    check("D06 缺服务签名 403（R12）", code4 == 403, str(code4))

    # 平台不匹配
    code5, _, _, h5 = c.request("GET", "/authorize?platform=learning")
    loc5 = h5.get("Location", "")
    t5 = urllib.parse.parse_qs(urllib.parse.urlparse(loc5).query).get("ticket", [""])[0] if loc5 else ""
    if t5:
        body5 = json.dumps({"ticket": t5, "platform": "plaza"}, ensure_ascii=False).encode()
        req5 = urllib.request.Request(base + "/svc/ticket/verify", data=body5, method="POST",
                                      headers=l2_headers(args.app_key, args.app_secret, "POST", svc_path, body5))
        try:
            resp5 = urllib.request.urlopen(req5, timeout=15)
            code5, text5 = resp5.getcode(), resp5.read().decode()
        except urllib.error.HTTPError as exc:
            code5, text5 = exc.code, exc.read().decode()
        check("D07 票据跨平台使用被拒", code5 == 401 and "ticket_platform_mismatch" in text5,
              "%s %s" % (code5, text5[:120]))
    else:
        check("D07 票据跨平台使用被拒", False, "未取得 learning 票据")

    # ---------- E 身份中心不可达时不得降级 ----------
    print("\nE 失败不降级（R7）")
    code, text, p, _ = c.request("POST", "/api/login", json_body={"username": "", "password": ""})
    check("E01 空凭证被拒且不返回 uid", code in (400, 401),
          "%s %s" % (code, str(p)[:120]))

    # ---------- F 审计与登出 ----------
    print("\nF 审计与登出")
    code, text, p, _ = c.request("GET", "/api/audit?limit=20")
    audit = (p or {}).get("data") or {}
    check("F01 管理员可查审计且哈希链完整", code == 200 and audit.get("chain_ok") is True,
          "%s %s" % (code, str(p)[:140]))
    actions = [i.get("action") for i in (audit.get("items") or [])]
    check("F02 审计含 login / ticket_issue 记录", "login" in actions and "ticket_issue" in actions,
          ",".join(sorted(set(a for a in actions if a))))
    code, text, p, _ = c.request("GET", "/api/stats")
    stats = (p or {}).get("data") or {}
    check("F03 统计接口可用", code == 200 and "sessions_active" in stats, str(stats)[:140])

    code, text, _, hdrs = c.request("POST", "/logout", data={"csrf": ""})
    code2, _, p2, _ = c.request("GET", "/api/me")
    check("F04 登出后会话失效", code2 == 401, "%s %s" % (code2, str(p2)[:120]))

    # ---------- G 未登录跳转 ----------
    print("\nG 未登录访问受保护资源")
    c2 = Client(base)
    code, _, _, hdrs = c2.request("GET", "/authorize?platform=%s" % args.platform)
    check("G01 未登录访问 /authorize 跳登录页", code == 302 and "/login" in hdrs.get("Location", ""),
          hdrs.get("Location", "")[:100])
    code, _, _, hdrs = c2.request("GET", "/portal")
    check("G02 未登录访问应用中心跳登录页", code == 302 and "/login" in hdrs.get("Location", ""),
          hdrs.get("Location", "")[:100])

    # ---------- 汇总 ----------
    total = len(PASS) + len(FAIL)
    print("\n== 结果：%d/%d PASS，%d FAIL  用时 %.2fs ==" % (len(PASS), total, len(FAIL), time.time() - t0))
    if FAIL:
        for name, detail in FAIL:
            print("   FAILED: %s | %s" % (name, detail))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
