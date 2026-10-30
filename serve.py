#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DickOnTop 本地静态服务器。

比 `python -m http.server` 多做几件事：
- 自动跳过被占用的端口（8080、8081 ...）；
- 补齐 .webmanifest / .js 的 MIME 类型；
- 根目录直接提供多尺寸 /favicon.ico，并把 /apple-touch-icon.png 指向 icons 目录，避免 404；
- 浏览器或手机中断连接时不再打印大段 traceback；
- 本地调试统一 no-store，避免改了页面还被缓存；
- 提供 /__proxy/ 反向代理，页面可以用同源地址转发到学校接口，绕开 CORS 限制。
"""

import os
import socket
import socketserver
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

if sys.version_info < (3, 7):
    print("需要 Python 3.7 或更高版本，当前版本：%s" % sys.version.split()[0])
    sys.exit(1)

ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)

PROXY_PREFIX = "/__proxy"
PROXY_TARGET = os.environ.get("DICKONTOP_PROXY_TARGET", "https://sports2.sdut.edu.cn").rstrip("/")
# 只允许转发到学校域名下的 /api/ 路径，避免本地服务变成万能代理
PROXY_ALLOWED_HOSTS = {"sports2.sdut.edu.cn"}
PROXY_TIMEOUT = 20

ALIASES = {
    "/apple-touch-icon.png": "/icons/apple-touch-icon-v22.png",
    "/apple-touch-icon-precomposed.png": "/icons/apple-touch-icon-v22.png",
}

TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}


class Handler(SimpleHTTPRequestHandler):
    server_version = "DickOnTopLocal/1.0"

    def translate_path(self, path):
        clean = urllib.parse.urlsplit(path).path
        if clean in ALIASES:
            clean = ALIASES[clean]
        return super().translate_path(clean)

    def guess_type(self, path):
        ext = os.path.splitext(path)[1].lower()
        if ext in TYPES:
            return TYPES[ext]
        return super().guess_type(path)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Service-Worker-Allowed", "/")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        super().end_headers()

    # ---------- /__proxy 同源转发 ----------

    def _proxy(self):
        parts = urllib.parse.urlsplit(self.path)
        if not parts.path.startswith(PROXY_PREFIX + "/"):
            self.send_error(404)
            return
        target_path = parts.path[len(PROXY_PREFIX):]
        if not target_path.startswith("/api/"):
            self.send_error(403, "only /api/ paths are proxied")
            return
        host = urllib.parse.urlsplit(PROXY_TARGET).netloc
        if host not in PROXY_ALLOWED_HOSTS:
            self.send_error(403, "target host not allowed")
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        body = self.rfile.read(length) if length > 0 else b""

        url = PROXY_TARGET + target_path
        if parts.query:
            url += "?" + parts.query

        req = urllib.request.Request(url, data=body or None, method=self.command)
        req.add_header("Content-Type", self.headers.get("Content-Type") or "application/json")
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", "DickOnTopLocal/1.0")

        status = 502
        payload = b'{"code":0,"msg":"proxy error"}'
        try:
            with urllib.request.urlopen(req, timeout=PROXY_TIMEOUT) as resp:
                payload = resp.read()
                status = resp.status
        except urllib.error.HTTPError as exc:
            payload = exc.read()
            status = exc.code
        except Exception as exc:  # 网络不通、证书错误、超时
            msg = str(exc).replace("\\", " ").replace('"', "'")
            payload = ('{"code":0,"msg":"proxy: %s"}' % msg).encode("utf-8")
            status = 502

        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        if self.path.startswith(PROXY_PREFIX + "/"):
            self._proxy()
        else:
            self.send_error(405, "POST only supported on " + PROXY_PREFIX)

    def do_GET(self):
        if self.path.startswith(PROXY_PREFIX + "/"):
            self._proxy()
        else:
            super().do_GET()

    def log_message(self, fmt, *args):
        sys.stdout.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))
        sys.stdout.flush()

    def log_error(self, fmt, *args):
        # 404 只保留请求行，不打印 "code 404, message File not found"
        pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionError, TimeoutError):
            self.close_connection = True

    def handle(self):
        try:
            super().handle()
        except (ConnectionError, TimeoutError):
            self.close_connection = True


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # Windows 下 SO_REUSEADDR 会让两个进程同时绑同一端口，这里关掉
    allow_reuse_address = False

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionError, TimeoutError)):
            return
        super().handle_error(request, client_address)


class Server6(Server):
    """双栈监听：浏览器解析 localhost 时可能先走 IPv6(::1)，
    只绑 IPv4 的话那一半请求会打到别的程序上。"""
    address_family = socket.AF_INET6

    def server_bind(self):
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        except OSError:
            pass
        # 不走 HTTPServer.server_bind 里的 getfqdn（会做 DNS 查询，启动变慢）
        socketserver.TCPServer.server_bind(self)
        self.server_name = "localhost"
        self.server_port = self.server_address[1]


def local_ips():
    ips = []
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(("8.8.8.8", 80))
            ips.append(sock.getsockname()[0])
        finally:
            sock.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips and not ip.startswith("127.") and not ip.startswith("169.254."):
                ips.append(ip)
    except OSError:
        pass
    return ips


def port_free(port):
    """真正判断端口能不能用。

    Windows 上 0.0.0.0:8080 和 127.0.0.1:8080 可以同时绑定成功，
    所以只测 0.0.0.0 会误判：别的程序（比如各种带调试端口的桌面软件）
    占着 127.0.0.1:8080 时，我们照样"绑定成功"，但浏览器访问
    localhost:8080 会打到那个程序上，页面打不开。
    """
    # 1) loopback 上不能已经有人在监听（IPv4 / IPv6 都看）
    for fam, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        try:
            probe = socket.socket(fam, socket.SOCK_STREAM)
        except OSError:
            continue
        probe.settimeout(0.25)
        try:
            if probe.connect_ex((host, port)) == 0:
                return False
        finally:
            probe.close()

    # 2) 双栈能绑上（同时覆盖 IPv4 与 IPv6）
    try:
        s6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
        try:
            s6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            s6.bind(("::", port))
        finally:
            s6.close()
        return True
    except OSError:
        pass

    # 3) 退一步只绑 IPv4
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("0.0.0.0", port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def verify_server(httpd, port):
    """绑定成功不代表浏览器能拿到我们的页面，发个真请求验一下。"""
    httpd.timeout = 2.0
    th = threading.Thread(target=httpd.handle_request, daemon=True)
    th.start()
    try:
        sock = socket.create_connection(("127.0.0.1", port), timeout=2.5)
    except OSError:
        return False
    chunks = []
    try:
        sock.settimeout(2.5)
        sock.sendall(b"GET /index.html HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        total = 0
        while total < 8192:
            try:
                buf = sock.recv(4096)
            except OSError:
                break
            if not buf:
                break
            chunks.append(buf)
            total += len(buf)
    except OSError:
        return False
    finally:
        sock.close()

    head = b"".join(chunks)
    first = head.split(b"\r\n", 1)[0]
    return b"200" in first and b"DickOnTop" in head


def make_server():
    for port in range(8080, 8100):
        if not port_free(port):
            continue
        for dual in (True, False):
            try:
                if dual:
                    httpd = Server6(("::", port), Handler)
                else:
                    httpd = Server(("0.0.0.0", port), Handler)
            except OSError:
                continue
            if verify_server(httpd, port):
                return httpd
            httpd.server_close()
        # 端口被别的程序抢先占了（localhost 打不到本页服务），换下一个
        print("  端口 %d 被其他程序占用（localhost 打不到本页），换下一个…" % port)
    print("8080-8099 都被占用了，请关掉占用端口的程序后重试。")
    sys.exit(1)


def main():
    httpd = make_server()
    port = httpd.server_address[1]
    print("=" * 44)
    print("  DickOnTop 本地服务器")
    print("=" * 44)
    print("  电脑访问: http://localhost:%d" % port)
    print()
    print("  手机访问（同一 WiFi）:")
    ips = local_ips()
    if ips:
        for ip in ips:
            print("    http://%s:%d" % (ip, port))
    else:
        print("    没有检测到局域网 IP，请检查网络连接")
    print()
    print("  同源代理（CORS 被拦时用）:")
    print("    /__proxy/api/... -> %s" % PROXY_TARGET)
    print("    页面里把接口地址填成 /__proxy 即可")
    print()
    print("  按 Ctrl+C 停止")
    print("=" * 44)
    sys.stdout.flush()

    # 自动打开浏览器，避免用户还去点旧的 localhost:8080（那里可能被别的软件占了）
    url = "http://localhost:%d/index.html" % port
    try:
        import webbrowser
        webbrowser.open(url)
    except Exception:
        pass

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n服务器已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
