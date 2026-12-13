#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统一登录平台 · 一键部署/回滚（本机执行，paramiko 推送）

两种落地形态自动识别：
  A. 部署在网关/论坛主机（8.138.246.181）：身份服务在同机回环，入口走 APISIX 路由 /sso/*
  B. 部署在业务主机（如考试平台 8.134.60.240）：身份服务跨机，经网关用 L2 签名调用，
     入口由该机 nginx 反代 /sso/ → 127.0.0.1:9100

    export YJ_HOST=8.134.60.240 YJ_USER=root YJ_PASS=***
    python3 deploy_sso.py --check                 # 只体检，不改服务器
    python3 deploy_sso.py                         # 部署（幂等）
    python3 deploy_sso.py --rollback              # 停服 + 摘入口（数据保留）

幂等项：用户/目录/配置/单元/入口全部按现状收敛；旧 config 与 nginx 配置先备份；
已有 sso.db 一律保留（不删会话与审计）。
"""
import argparse
import json
import os
import sys
import time

try:
    import paramiko
except ImportError:
    sys.exit("需要 paramiko：pip install paramiko")

HERE = os.path.dirname(os.path.abspath(__file__))
HOST = os.environ.get("YJ_HOST", "8.138.246.181")
PORT = int(os.environ.get("YJ_PORT", "22"))
USER = os.environ.get("YJ_USER", "root")
PWD = os.environ.get("YJ_PASS", "")
REMOTE_DIR = "/opt/jingyuan-sso"
CONF_DIR = "/etc/jingyuan-sso"
UNIT = "/etc/systemd/system/jingyuan-sso.service"
NGINX_CONF = "/etc/nginx/conf.d/yj-exam.conf"
NGINX_MARK_BEGIN = "    # >>> jingyuan-sso >>>"
NGINX_MARK_END = "    # <<< jingyuan-sso <<<"
UPLOAD = ["sso_service.py", "identity_adapter.py", "sso_client.py", "verify_sso.py",
          "gw_sso_route.py", "README.md"]
DOCS = ["统一登录平台_方案与交付说明.md", "平台架构说明.md", "接口定义.md", "接入配置.md"]


class Remote(object):
    def __init__(self):
        self.c = paramiko.SSHClient()
        self.c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        self.c.connect(HOST, PORT, USER, PWD, timeout=20, banner_timeout=20,
                       auth_timeout=20, look_for_keys=False, allow_agent=False)
        self.sftp = self.c.open_sftp()

    def run(self, cmd, timeout=180, quiet=False):
        stdin, stdout, stderr = self.c.exec_command(cmd, timeout=timeout)
        out = stdout.read().decode("utf-8", "replace")
        err = stderr.read().decode("utf-8", "replace")
        code = stdout.channel.recv_exit_status()
        if not quiet:
            if out.strip():
                print(out.rstrip())
            if err.strip():
                sys.stderr.write(err.rstrip() + "\n")
        return code, out, err

    def put(self, local, remote, mode=None):
        total = os.path.getsize(local)
        with open(local, "rb") as src, self.sftp.open(remote, "wb") as dst:
            dst.set_pipelined(True)
            while True:
                chunk = src.read(262144)
                if not chunk:
                    break
                dst.write(chunk)
        if mode:
            self.sftp.chmod(remote, mode)
        size = self.sftp.stat(remote).st_size
        if size != total:
            raise RuntimeError("上传不完整 %s: %s != %s" % (remote, size, total))
        return size

    def read(self, remote):
        with self.sftp.open(remote, "r") as fh:
            return fh.read().decode("utf-8", "replace")

    def write_text(self, remote, text, mode=None):
        with self.sftp.open(remote, "w") as fh:
            fh.write(text)
        if mode:
            self.sftp.chmod(remote, mode)

    def exists(self, path):
        try:
            self.sftp.stat(path)
            return True
        except IOError:
            return False

    def close(self):
        try:
            self.sftp.close()
        finally:
            self.c.close()


def step(msg):
    print("\n=== %s ===" % msg)


def load_secrets(path):
    if not os.path.isfile(path):
        raise SystemExit("找不到密钥文件：%s（需要 app_keys 与 forum_internal_sign_secret）" % path)
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def detect(r):
    info = {"identity_local": r.exists("/opt/jingyuan-identity/identity_client.py"),
            "apisix": r.exists("/usr/local/apisix/conf/config.yaml") or r.exists("/etc/apisix/config.yaml"),
            "nginx_exam": r.exists(NGINX_CONF),
            "nginx": r.exists("/usr/sbin/nginx") or r.exists("/usr/bin/nginx")}
    return info


def preflight(r):
    step("部署前体检")
    code, out, _ = r.run("hostname; python3 -V 2>&1", quiet=True)
    print(out.strip())
    for unit in ("nginx", "yj-exam", "apisix", "jingyuan-identity", "jingyuan-wechat"):
        code, out, _ = r.run("systemctl is-active %s 2>/dev/null || true" % unit, quiet=True)
        if out.strip() and out.strip() != "inactive":
            print("%-18s: %s" % (unit, out.strip()))
    code, out, _ = r.run("ss -lntp | grep -c ':9100 ' || true", quiet=True)
    print("9100 占用        : %s" % out.strip())
    code, out, _ = r.run("free -m | awk 'NR==2{print $4\" MB free\"}'", quiet=True)
    print("可用内存         : %s" % out.strip())
    info = detect(r)
    print("身份服务同机     : %s" % ("是" if info["identity_local"] else "否（将经网关调用）"))
    print("入口形态         : %s" % ("APISIX" if info["apisix"] else ("nginx" if info["nginx"] else "未知")))
    return info


def build_config(secrets, public_base, identity_base, identity_local):
    app_keys = secrets.get("app_keys") or {}
    exam_secret = (app_keys.get("jy-exam-svc") or {}).get("secret", "")
    if not exam_secret:
        raise SystemExit("密钥文件缺少 jy-exam-svc")
    l2_keys = dict((k, v.get("secret")) for k, v in app_keys.items())
    return {
        "listen_host": "127.0.0.1",
        "listen_port": 9100,
        "public_base": public_base.rstrip("/"),
        "db_path": REMOTE_DIR + "/sso.db",
        "session_ttl": 28800,
        "ticket_ttl": 60,
        "cookie_name": "jy_sso_sid",
        "cookie_secure": False,
        "cookie_domain": "",
        "login_max_fail": 10,
        "login_fail_window": 600,
        "loopback_only": True,
        "identity": {
            "base": identity_base,
            "login_path": "/identity/v1/login",
            "app_key": "jy-exam-svc",
            "app_secret": exam_secret,
            "internal_secret": secrets.get("forum_internal_sign_secret", ""),
            "client_module": "/opt/jingyuan-identity" if identity_local else "/nonexistent",
            "strategy": "direct-l2" if not identity_local else "",
            "user_field": "login",
            "pass_field": "pass",
            "timeout": 8,
        },
        "l2": {"app_secret": "", "app_keys": l2_keys},
        "allowed_app_keys": sorted(k for k in l2_keys if k.startswith("jy-")),
        "platforms": {
            "forum": {"name": "警院论坛", "desc": "校园问答、公告与交流主阵地",
                      "entry": "http://8.138.246.181/", "callback": "", "enabled": True},
            "learning": {"name": "自学平台", "desc": "课程学习、进度与完课记录",
                         "entry": "", "callback": "", "enabled": True},
            "exam": {"name": "智慧考试", "desc": "在线考试、成绩与试卷分析",
                     "entry": "http://" + HOST + "/", "callback": "", "enabled": True},
            "workshop": {"name": "实训工坊", "desc": "实训任务、作品与工时记录",
                         "entry": "", "callback": "", "enabled": True},
            "plaza": {"name": "校园广场", "desc": "公开信息流与校园动态",
                      "entry": "", "callback": "", "enabled": True},
        },
    }


UNIT_TMPL = """[Unit]
Description=Jingyuan Unified Sign-On (jingyuan-sso)
Documentation=file:/opt/jingyuan-sso/README.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=jysso
Group=jysso
WorkingDirectory=/opt/jingyuan-sso
Environment=JY_SSO_CONFIG=/etc/jingyuan-sso/config.json
Environment=PYTHONUNBUFFERED=1
ExecStart=/usr/bin/python3 /opt/jingyuan-sso/sso_service.py
Restart=always
RestartSec=3
KillSignal=SIGINT
TimeoutStopSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=/opt/jingyuan-sso
LimitNOFILE=8192
StandardOutput=journal
StandardError=journal
SyslogIdentifier=jingyuan-sso

[Install]
WantedBy=multi-user.target
"""


def patch_nginx(r, backup_ts):
    step("接入入口：nginx 反代 /sso/ → 127.0.0.1:9100")
    original = r.read(NGINX_CONF)
    bak = "/opt/backups/sso-%s/yj-exam.conf" % backup_ts
    r.run("mkdir -p /opt/backups/sso-%s && cp -a %s %s" % (backup_ts, NGINX_CONF, bak), quiet=True)
    if NGINX_MARK_BEGIN in original:
        print("已存在接入片段，先摘除旧片段再重装")
        lines = original.splitlines()
        keep, skip = [], False
        for ln in lines:
            if ln.strip().startswith("# >>> jingyuan-sso"):
                skip = True
                continue
            if ln.strip().startswith("# <<< jingyuan-sso"):
                skip = False
                continue
            if not skip:
                keep.append(ln)
        original = "\n".join(keep) + "\n"
    block = (NGINX_MARK_BEGIN + "\n"
             "    location /sso/ {\n"
             "        proxy_pass http://127.0.0.1:9100/sso/;\n"
             "        proxy_http_version 1.1;\n"
             "        proxy_set_header Host $host;\n"
             "        proxy_set_header X-Real-IP $remote_addr;\n"
             "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n"
             "        proxy_set_header X-Forwarded-Proto $scheme;\n"
             "        proxy_read_timeout 20s;\n"
             "    }\n"
             + NGINX_MARK_END + "\n")
    # 插到 server 块内、第一个 location 之前
    lines = original.splitlines()
    insert_at = None
    for idx, ln in enumerate(lines):
        if ln.strip().startswith("location ") and ln.startswith("    "):
            insert_at = idx
            break
    if insert_at is None:
        raise SystemExit("未在 %s 找到 location 块，放弃自动改造" % NGINX_CONF)
    new_text = "\n".join(lines[:insert_at]) + "\n" + block + "\n".join(lines[insert_at:]) + "\n"
    r.write_text(NGINX_CONF, new_text, mode=0o644)
    code, out, err = r.run("nginx -t 2>&1", quiet=True)
    print(out.strip() or err.strip())
    if code != 0:
        print("nginx 配置校验失败，回滚该文件")
        r.run("cp -a %s %s" % (bak, NGINX_CONF), quiet=True)
        return False
    r.run("systemctl reload nginx && systemctl is-active nginx", quiet=True)
    print("nginx 已 reload（备份 %s）" % bak)
    return True


def unpatch_nginx(r):
    if not r.exists(NGINX_CONF):
        return
    original = r.read(NGINX_CONF)
    if NGINX_MARK_BEGIN not in original:
        return
    keep, skip = [], False
    for ln in original.splitlines():
        if ln.strip().startswith("# >>> jingyuan-sso"):
            skip = True
            continue
        if ln.strip().startswith("# <<< jingyuan-sso"):
            skip = False
            continue
        if not skip:
            keep.append(ln)
    r.write_text(NGINX_CONF, "\n".join(keep) + "\n", mode=0o644)
    r.run("nginx -t && systemctl reload nginx", quiet=True)
    print("nginx 接入片段已摘除")


def deploy(r, args, info):
    ts = time.strftime("%Y%m%d-%H%M%S")
    step("备份现状 → /opt/backups/sso-%s" % ts)
    r.run("mkdir -p /opt/backups/sso-%s && "
          "(test -d {d} && cp -a {d} /opt/backups/sso-{t}/opt-jingyuan-sso || true) && "
          "(test -f {c}/config.json && cp -a {c}/config.json /opt/backups/sso-{t}/ || true) && "
          "(test -f {u} && cp -a {u} /opt/backups/sso-{t}/ || true)"
          .format(d=REMOTE_DIR, t=ts, c=CONF_DIR, u=UNIT), quiet=True)
    print("备份完成")

    step("创建运行用户与目录")
    r.run("id jysso >/dev/null 2>&1 || useradd --system --no-create-home --shell /sbin/nologin jysso; "
          "mkdir -p %s %s %s/docs; chown -R jysso:jysso %s %s"
          % (REMOTE_DIR, CONF_DIR, REMOTE_DIR, REMOTE_DIR, CONF_DIR), quiet=True)
    print("用户 jysso / 目录就绪")

    step("上传服务文件")
    for name in UPLOAD:
        local = os.path.join(HERE, name)
        if not os.path.isfile(local):
            continue
        size = r.put(local, REMOTE_DIR + "/" + name, mode=0o640)
        print("  %-24s %7d bytes" % (name, size))
    for doc in DOCS:
        local = os.path.join(HERE, "docs", doc)
        if os.path.isfile(local):
            r.put(local, REMOTE_DIR + "/docs/" + doc, mode=0o640)
    print("  docs/ 已上传")
    # sftp 以 root 写入，必须在上传之后再改属主，否则 jysso 读不到
    r.run("chown -R jysso:jysso %s && chmod -R u+rwX,g+rX,o-rwx %s" % (REMOTE_DIR, REMOTE_DIR),
          quiet=True)
    print("  属主已改为 jysso:jysso")

    step("生成配置（0600）")
    identity_base = args.identity_base or ("http://127.0.0.1:9099" if info["identity_local"]
                                           else "http://8.138.246.181")
    cfg = build_config(load_secrets(args.secrets), args.public_base, identity_base, info["identity_local"])
    tmp = os.path.join(HERE, "dist", "config.json")
    if not os.path.isdir(os.path.dirname(tmp)):
        os.makedirs(os.path.dirname(tmp))
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, ensure_ascii=False, indent=2)
    r.put(tmp, CONF_DIR + "/config.json", mode=0o600)
    os.remove(tmp)
    r.run("chown jysso:jysso %s/config.json && chmod 600 %s/config.json && "
          "stat -c '%%n %%a %%U:%%G' %s/config.json" % (CONF_DIR, CONF_DIR, CONF_DIR), quiet=True)
    print("identity → %s（%s）" % (identity_base, "同机" if info["identity_local"] else "跨机 L2 签名"))

    step("安装 systemd 单元并启动")
    r.write_text(UNIT, UNIT_TMPL, mode=0o644)
    r.run("systemctl daemon-reload && systemctl enable jingyuan-sso >/dev/null 2>&1; "
          "systemctl restart jingyuan-sso && sleep 2 && systemctl is-active jingyuan-sso")

    step("接入入口")
    if info["apisix"] and not info["nginx_exam"]:
        r.run("cd %s && python3 gw_sso_route.py" % REMOTE_DIR)
    elif info["nginx_exam"]:
        if not patch_nginx(r, ts):
            raise SystemExit("nginx 接入失败，已还原配置")
    else:
        print("未识别到 APISIX 或目标 nginx 站点，跳过入口注册（请手工反代 /sso/）")

    step("自检")
    r.run("curl -s --noproxy '*' http://127.0.0.1:9100/sso/healthz", quiet=True)
    r.run("curl -s --noproxy '*' -o /dev/null -w 'loopback /sso/login → %%{http_code}\\n' "
          "http://127.0.0.1:9100/sso/login", quiet=True)
    r.run("curl -s --noproxy '*' -o /dev/null -w 'public   /sso/login → %%{http_code}\\n' "
          "%s/login" % args.public_base.rstrip("/"), quiet=True)
    return ts


def rollback(r):
    step("回滚：停服 + 摘入口（保留数据）")
    info = detect(r)
    if info["apisix"] and r.exists(REMOTE_DIR + "/gw_sso_route.py"):
        r.run("cd %s && python3 gw_sso_route.py --remove || true" % REMOTE_DIR, quiet=True)
    unpatch_nginx(r)
    r.run("systemctl stop jingyuan-sso 2>/dev/null || true; "
          "systemctl disable jingyuan-sso 2>/dev/null || true; rm -f %s; systemctl daemon-reload" % UNIT,
          quiet=True)
    print("服务已停止、入口已摘除；数据保留在 %s" % REMOTE_DIR)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--rollback", action="store_true")
    ap.add_argument("--public-base", default=os.environ.get("SSO_PUBLIC_BASE", "http://" + HOST + "/sso"))
    ap.add_argument("--identity-base", default=os.environ.get("SSO_IDENTITY_BASE", ""))
    ap.add_argument("--secrets", default=os.environ.get(
        "SSO_SECRETS", os.path.join(HERE, "..", "gw-integration", "configs", "secrets.json")))
    args = ap.parse_args()
    if not PWD:
        sys.exit("请先 export YJ_PASS=<root 口令>")
    print("目标 %s  public=%s" % (HOST, args.public_base))
    r = Remote()
    try:
        info = preflight(r)
        if args.check:
            print("\n体检完成（未修改服务器）")
            return 0
        if args.rollback:
            rollback(r)
            return 0
        ts = deploy(r, args, info)
        print("\n部署完成。备份目录 /opt/backups/sso-%s" % ts)
        print("验收：python3 verify_sso.py --base %s --expect-uid <uid>" % args.public_base)
        return 0
    finally:
        r.close()


if __name__ == "__main__":
    sys.exit(main())
