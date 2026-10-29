"""Run production board discovery/download in an isolated Chromium extension."""

from __future__ import annotations

import argparse
import datetime
import hashlib
import html
import json
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--download-limit", type=int, default=8, help="0 downloads every discovered image")
    parser.add_argument("--download-offset", type=int, default=0, help="Resume a bounded validation at a failing image")
    parser.add_argument("--site", choices=["all", "pinterest", "huaban"], default="all")
    parser.add_argument("--desktop-root", type=Path, help="Use the production desktop CDN candidate rules")
    parser.add_argument(
        "--huaban-via-wisp", type=Path, help="Record Huaban API pages through this desktop's Wisp session"
    )
    args = parser.parse_args()
    received: dict[str, bytes] = {}
    desktop_root = args.desktop_root or args.huaban_via_wisp
    candidates = lambda url: [url]
    previews = lambda url: []
    if desktop_root:
        sys.path.insert(0, str(desktop_root))
        from core.browser.page_reader import full_res_candidates, huaban_preview_candidates

        candidates = full_res_candidates
        previews = huaban_preview_candidates
    pages = {}
    if args.huaban_via_wisp:
        cursor = ""
        while True:
            url = "https://huaban.com/v3/boards/46943100/pins?limit=100" + (f"&max={cursor}" if cursor else "")
            read = subprocess.run(
                [
                    sys.executable,
                    "-X",
                    "utf8",
                    str(args.huaban_via_wisp / "scripts/wisp_probe.py"),
                    "read",
                    "--url",
                    url,
                    "--max-chars",
                    "20000",
                    "--max-links",
                    "0",
                    "--scroll",
                    "0",
                    "--include-html",
                    "--raw",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
                timeout=90,
            )
            document = json.loads(read.stdout)
            match = re.search(r"<pre[^>]*>(.*?)</pre>", document.get("html", ""), re.S)
            assert match, "Wisp API read did not return a complete JSON document"
            page = json.loads(html.unescape(match[1]))
            pages[cursor] = page
            pins = page.get("pins", [])
            if not pins:
                break
            next_cursor = str(pins[-1]["pin_id"])
            assert next_cursor != cursor
            cursor = next_cursor
        print(json.dumps({"recorded_huaban_pins": sum(len(p.get("pins", [])) for p in pages.values())}), flush=True)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            content = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            received[self.path] = content
            self.send_response(200)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.end_headers()

        def do_GET(self):
            parsed = urlsplit(self.path)
            if parsed.path.startswith("/v3/boards/"):
                cursor = parse_qs(parsed.query).get("max", [""])[0]
                body = json.dumps(pages[cursor], ensure_ascii=False).encode("utf-8")
                mime = "application/json"
            else:
                body, mime = b"<!doctype html><h1>GUNS</h1>", "text/html"
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with tempfile.TemporaryDirectory(prefix="Wisp_采集板验证_") as tmp:
        base = Path(tmp)
        extension = base / "测试扩展"
        shutil.copytree(ROOT / "extension" / "background", extension / "background")
        (extension / "manifest.json").write_text(
            json.dumps(
                {
                    "manifest_version": 3,
                    "name": "Board validation",
                    "version": "1.0",
                    "permissions": ["debugger", "tabs", "scripting", "storage", "alarms"],
                    "host_permissions": ["<all_urls>"],
                    "background": {"service_worker": "test.js", "type": "module"},
                }
            ),
            encoding="utf-8",
        )
        (extension / "test.js").write_text(
            """
import { harvestBoard } from './background/handlers/reference_board.js';
import { fetchFullImages } from './background/handlers/reference_resources.js';
globalThis.runBoard = async payload => {
    const items = [];
    const result = await harvestBoard(payload, (_type, p) => items.push(...p.items));
    return {result, items};
};
globalThis.downloadImages = fetchFullImages;
""",
            encoding="utf-8",
        )
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        fixture = None
        flags = [f"--disable-extensions-except={extension}", f"--load-extension={extension}"]
        if pages:
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "huaban.com")])
            now = datetime.datetime.now(datetime.timezone.utc)
            cert = (
                x509.CertificateBuilder()
                .subject_name(name)
                .issuer_name(name)
                .public_key(key.public_key())
                .serial_number(x509.random_serial_number())
                .not_valid_before(now)
                .not_valid_after(now + datetime.timedelta(days=1))
                .sign(key, hashes.SHA256())
            )
            (base / "key.pem").write_bytes(
                key.private_bytes(
                    serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
                )
            )
            (base / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
            fixture = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(base / "cert.pem", base / "key.pem")
            fixture.socket = tls.wrap_socket(fixture.socket, server_side=True)
            threading.Thread(target=fixture.serve_forever, daemon=True).start()
            flags += [
                "--ignore-certificate-errors",
                "--no-proxy-server",
                f"--host-resolver-rules=MAP huaban.com 127.0.0.1:{fixture.server_port}",
            ]
        try:
            with sync_playwright() as p:
                probe = p.chromium.launch(headless=True)
                try:
                    user_agent = probe.new_page().evaluate("navigator.userAgent").replace("HeadlessChrome/", "Chrome/")
                finally:
                    probe.close()
                context = p.chromium.launch_persistent_context(
                    str(base / "中文 浏览器配置"),
                    headless=True,
                    channel="chromium",
                    user_agent=user_agent,
                    args=[*flags, f"--user-agent={user_agent}"],
                )
                try:
                    worker = (
                        context.service_workers[0]
                        if context.service_workers
                        else context.wait_for_event("serviceworker")
                    )
                    boards = [
                        ("pinterest", "https://www.pinterest.com/bastetrogen/pose/%E5%8D%8A%E8%BA%AB%E5%83%8F-pose/"),
                        ("huaban", "https://huaban.com/boards/46943100"),
                    ]
                    for site, url in boards:
                        if args.site != "all" and args.site != site:
                            continue
                        out = worker.evaluate(
                            "p => runBoard(p)",
                            {
                                "url": url,
                                "harvest_id": site,
                                "rules": {
                                    "image": "img",
                                    "title": "h1",
                                    "api": {
                                        "kind": "pinterest_board_feed" if site == "pinterest" else "huaban_v3",
                                        "page_size": 100,
                                    },
                                },
                            },
                        )
                        result, items = out["result"], out["items"]
                        print(json.dumps({"site": site, **result}, ensure_ascii=False), flush=True)
                        assert result["stopped_by"] == "api_end", result
                        assert len(items) == len({item["pin_id"] for item in items})
                        assert len(items) > 20, len(items)
                        if site == "pinterest":
                            assert result["board_title"] == "半身像 pose"
                            assert result["expected_count"] >= len(items), result
                        elif pages:
                            assert len(items) == sum(len(p.get("pins", [])) for p in pages.values())
                        selected = items[args.download_offset :]
                        if args.download_limit:
                            selected = selected[: args.download_limit]
                        done = 0
                        preview_count = 0
                        for start in range(0, len(selected), 4):
                            batch = selected[start : start + 4]
                            request = [
                                {
                                    "url": item["url"],
                                    "candidates": candidates(item["url"]),
                                    "fallback_candidates": previews(item["url"]),
                                    "ingest_url": f"http://127.0.0.1:{server.server_port}/wisp/ingest/{site}-{start + i}",
                                }
                                for i, item in enumerate(batch)
                            ]
                            downloaded = worker.evaluate("p => downloadImages(p)", {"items": request})
                            assert downloaded["ok_count"] == len(batch), [
                                {"ok": r["ok"], "reason": r.get("reason"), "status": r.get("status")}
                                for r in downloaded["results"]
                            ]
                            preview_count += sum(bool(r.get("preview_fallback")) for r in downloaded["results"])
                            for i in range(len(batch)):
                                data = received[f"/wisp/ingest/{site}-{start + i}"]
                                assert data and len(data) == downloaded["results"][i]["bytes"]
                                dest = base / "原图 缓存" / f"{site}-{start + i}.image"
                                dest.parent.mkdir(exist_ok=True)
                                dest.write_bytes(data)
                                assert hashlib.sha256(dest.read_bytes()).digest() == hashlib.sha256(data).digest()
                            done += len(batch)
                            print(
                                json.dumps(
                                    {
                                        "site": site,
                                        "downloaded": done,
                                        "total": len(selected),
                                        "hd_fallback": preview_count,
                                    }
                                ),
                                flush=True,
                            )
                finally:
                    context.close()
        finally:
            if fixture:
                fixture.shutdown()
                fixture.server_close()
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()
