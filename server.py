"""静态文件服务器（发布用）：所有响应带 no-store，保证每次发版浏览器立刻拉新。

用法：python3 server.py <port>   （或读 PORT 环境变量，默认 3000）
"""
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", 3000))


class NoCacheHandler(SimpleHTTPRequestHandler):
    """每次都让浏览器/网关重新拉取，杜绝发版后旧缓存问题。"""

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # 静默访问日志


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), NoCacheHandler)
    print(f"serving /workspace at :{PORT} (no-store)", flush=True)
    server.serve_forever()
