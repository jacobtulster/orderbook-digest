"""Serve the dashboard and proxy Kalshi and the 4casters board."""
from __future__ import annotations

import argparse
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import heat_cache
KALSHI = "https://api.elections.kalshi.com"
FOURCASTERS = "https://api.4casters.io"


def fourcasters_token():
    token = (os.environ.get("FOURCASTERS_TOKEN") or os.environ.get("FOURCASTERS_API_KEY") or "").strip()
    if token:
        return token
    path = os.path.join(ROOT, ".4casters-token")
    if os.path.exists(path):
        return open(path, encoding="utf-8").read().strip()
    return ""


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.rstrip("/") == "/heat/books.json":
            body = heat_cache.snapshot_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/proxy/kalshi/"):
            self.proxy_kalshi()
            return
        if self.path.startswith("/proxy/4casters/"):
            self.proxy_fourcasters()
            return
        if self.path.startswith("/proxy/espn"):
            self.proxy_espn()
            return
        super().do_GET()

    def proxy_espn(self):
        from urllib.parse import parse_qs, urlparse
        target = (parse_qs(urlparse(self.path).query).get("u") or [""])[0]
        if not target.startswith("https://site.api.espn.com/"):
            self.send_response(400)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"bad espn url")
            return
        req = Request(target, headers={"Accept": "application/json", "User-Agent": "orderbook-heat-map"})
        try:
            with urlopen(req, timeout=30) as res:
                body = res.read()
                self.send_response(res.status)
                self.send_header("Content-Type", res.headers.get("Content-Type", "application/json"))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)
        except HTTPError as err:
            self.send_response(err.code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(err.read())
        except URLError as err:
            self.send_response(502)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(str(err.reason).encode("utf-8"))

    def proxy_kalshi(self):
        target = KALSHI + self.path[len("/proxy/kalshi") :]
        req = Request(target, headers={"Accept": "application/json", "User-Agent": "orderbook-heat-map"})
        try:
            with urlopen(req, timeout=30) as res:
                body = res.read()
                self.send_response(res.status)
                self.send_header("Content-Type", res.headers.get("Content-Type", "application/json"))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)
        except HTTPError as err:
            body = err.read()
            self.send_response(err.code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        except URLError as err:
            msg = str(err.reason).encode("utf-8")
            self.send_response(502)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(msg)

    def proxy_fourcasters(self):
        target = FOURCASTERS + self.path[len("/proxy/4casters") :]
        headers = {
            "Accept": "application/json",
            "Origin": "https://4casters.io",
            "Referer": "https://4casters.io/",
        }
        token = fourcasters_token()
        if token:
            headers["Authorization"] = token
        try:
            from curl_cffi import requests as cf_requests
            res = cf_requests.get(target, headers=headers, impersonate="chrome", timeout=30)
            body = res.content
            self.send_response(res.status_code)
            self.send_header("Content-Type", res.headers.get("Content-Type", "application/json"))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(body)
            return
        except Exception:
            pass
        req = Request(target, headers={**headers, "User-Agent": "orderbook-heat-map"})
        try:
            with urlopen(req, timeout=30) as res:
                body = res.read()
                self.send_response(res.status)
                self.send_header("Content-Type", res.headers.get("Content-Type", "application/json"))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)
        except HTTPError as err:
            body = err.read()
            self.send_response(err.code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        except URLError as err:
            msg = str(err.reason).encode("utf-8")
            self.send_response(502)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(msg)

    def log_message(self, fmt, *args):
        if self.path.startswith("/proxy/"):
            return
        super().log_message(fmt, *args)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    heat_cache.start_cache()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Serving {ROOT} on http://127.0.0.1:{args.port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
