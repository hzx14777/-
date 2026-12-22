#!/usr/bin/env python3
"""通过 SSH exec 通道分块 base64 上传文件（绕过 paramiko sftp.open 的 ENOENT 问题）"""
import base64
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from remote import connect


def main(local, remote, chunk=120000):
    data = base64.b64encode(open(local, "rb").read()).decode("ascii")
    tmp = f"/tmp/.push_{os.getpid()}.b64"
    c = connect()
    try:
        def run(cmd):
            stdin, stdout, stderr = c.exec_command(cmd, timeout=120)
            out = stdout.read().decode("utf-8", "replace")
            err = stderr.read().decode("utf-8", "replace")
            code = stdout.channel.recv_exit_status()
            if code != 0:
                raise RuntimeError(f"cmd failed ({code}): {cmd[:80]} {err[:200]}")
            return out

        run(f"rm -f {tmp} && : > {tmp}")
        for i in range(0, len(data), chunk):
            part = data[i:i + chunk]
            run(f"printf '%s' '{part}' >> {tmp}")
        run(f"base64 -d {tmp} > '{remote}' && rm -f {tmp}")
        print(f"uploaded {local} -> {remote} ({os.path.getsize(local)} bytes)")
    finally:
        c.close()


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
