"""Real Chromium permission regression with local HTTPS Pinterest fixtures.

Run with a Python environment containing Playwright, cryptography and Pillow.
The temporary profile and extensions never connect to Nephele Native Messaging.
"""

from __future__ import annotations

import argparse
import datetime
import json
import shutil
import ssl
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from PIL import Image
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]


def write(path: Path, value: str | dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value) if isinstance(value, dict) else value, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe-only", action="store_true")
    parser.add_argument("--live", action="store_true", help="Read real Pinterest in the isolated guest profile")
    parser.add_argument(
        "--desktop-root", type=Path, help="Also validate real download and import with this desktop checkout"
    )
    args = parser.parse_args()
    bookmarks = []
    image = BytesIO()
    Image.new("RGB", (320, 320), "#448888").save(image, format="PNG")
    png = image.getvalue()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            parsed = urlsplit(self.path)
            params = parse_qs(parsed.query)
            status, mime = 200, "text/html"
            if self.headers.get("Host") == "i.pinimg.com":
                body, mime = png, "image/png"
            elif parsed.path.startswith("/resource/"):
                options = json.loads(params.get("data", ['{"options":{}}'])[0])["options"]
                query = options.get("query", "")
                status = {"unauthorized": 401, "blocked": 403, "rate_limited": 429}.get(query, 200)
                if query == "dom" or status != 200:
                    body = b"not json"
                else:
                    mark = options.get("bookmarks", [])
                    bookmarks.append(mark)
                    start = 60 if mark else 0
                    results = [
                        {"id": str(i), "images": {"236x": {"url": f"https://i.pinimg.com/236x/test/{i}.png"}}}
                        for i in range(start, start + 60)
                    ]
                    body = json.dumps(
                        {
                            "resource_response": {
                                "bookmark": "-end-" if mark else "page-two",
                                "data": {"results": results},
                            }
                        }
                    ).encode("utf-8")
                    mime = "application/json"
            else:
                if params.get("q") == ["login"]:
                    self.send_response(302)
                    self.send_header("Location", "/login/")
                    self.end_headers()
                    return
                images = "".join(
                    f'<a href="/pin/{i}/"><img width="320" height="320" src="https://i.pinimg.com/236x/test/{i}.png"></a>'
                    for i in range(12)
                )
                body = f"<!doctype html><title>Pinterest fixture</title><body>{images}</body>".encode("utf-8")
                if params.get("q") == ["captcha"]:
                    body = b"<!doctype html><title>Security Verification</title><body>Verify</body>"
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (ConnectionError, ssl.SSLEOFError):
                pass  # Background tabs can close while their images are loading.

    with tempfile.TemporaryDirectory(prefix="Wisp_红P验证_") as tmp:
        base = Path(tmp)
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "www.pinterest.com")])
        cert = (
            x509.CertificateBuilder()
            .subject_name(name)
            .issuer_name(name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(datetime.datetime.now(datetime.timezone.utc))
            .not_valid_after(datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=1))
            .sign(key, hashes.SHA256())
        )
        (base / "key.pem").write_bytes(
            key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
            )
        )
        (base / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(base / "cert.pem", base / "key.pem")
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        ext, other = base / "reader", base / "conflict"
        shutil.copytree(ROOT / "extension" / "background", ext / "background")
        write(
            ext / "manifest.json",
            {
                "manifest_version": 3,
                "name": "Pinterest reader test",
                "version": "1.0",
                "permissions": ["debugger", "scripting", "tabs", "storage", "alarms"],
                "host_permissions": ["<all_urls>"],
                "background": {"service_worker": "test.js", "type": "module"},
            },
        )
        write(
            ext / "test.js",
            """
import { CdpSession } from './background/cdp.js';
import { PinterestSession } from './background/handlers/pinterest_session.js';
import { fetchPinterestReferences } from './background/handlers/reference_pinterest.js';
import { closeAllReferenceSessions } from './background/handlers/reference_sessions.js';
globalThis.reader = fetchPinterestReferences;
globalThis.closeSessions = closeAllReferenceSessions;
globalThis.PinterestSession = PinterestSession;
globalThis.probe = async tabId => {
    const session = new CdpSession(tabId);
    let error = '';
    try { await session.attach(); await session.evaluateFn(() => document.title); }
    catch (e) { error = e.message; }
    finally { await session.detach(); }
    const results = await chrome.scripting.executeScript({target: {tabId, frameIds: [0]}, func: () => document.title});
    return {error, title: results[0].result};
};
""",
        )
        write(
            other / "manifest.json",
            {
                "manifest_version": 3,
                "name": "Extension iframe test",
                "version": "1.0",
                "content_scripts": [
                    {"matches": ["https://www.pinterest.com/*"], "js": ["inject.js"], "run_at": "document_end"}
                ],
                "web_accessible_resources": [{"resources": ["frame.html"], "matches": ["https://www.pinterest.com/*"]}],
            },
        )
        write(
            other / "inject.js",
            """
if (!location.search.includes('clean')) {
    const frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('frame.html');
    document.body.appendChild(frame);
}
""",
        )
        write(other / "frame.html", "<!doctype html><title>Other extension</title>")
        try:
            with sync_playwright() as p:
                port = server.server_port
                flags = [f"--disable-extensions-except={ext},{other}", f"--load-extension={ext},{other}"]
                if not args.live:
                    flags += [
                        "--ignore-certificate-errors",
                        "--no-proxy-server",
                        f"--host-resolver-rules=MAP www.pinterest.com 127.0.0.1:{port}, MAP i.pinimg.com 127.0.0.1:{port}",
                    ]
                ctx = p.chromium.launch_persistent_context(
                    str(base / "浏览器配置"),
                    headless=True,
                    channel="chromium",
                    args=flags,
                )
                try:
                    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
                    if args.live:
                        result = worker.evaluate(
                            "payload => reader(payload)",
                            {"query": "female knight armor fantasy illustration", "max_items": 12},
                        )
                        print(
                            json.dumps(
                                {
                                    "live": True,
                                    "total": result["total"],
                                    "diag": result.get("diag"),
                                    "has_more": result.get("has_more"),
                                }
                            ),
                            flush=True,
                        )
                        assert result["items"], "Live Pinterest returned no images"
                        first = result["items"][0]
                        downloaded = worker.evaluate(
                            """async item => {
                            const r = await fetch(item.large_url);
                            const b = await r.blob();
                            const bitmap = await createImageBitmap(b);
                            const out = {status:r.status,bytes:b.size,width:bitmap.width,height:bitmap.height};
                            bitmap.close();
                            return out;
                        }""",
                            first,
                        )
                        assert downloaded["status"] == 200 and downloaded["width"] > 0, downloaded
                        print(json.dumps({"live_image": downloaded}), flush=True)
                        if args.desktop_root:
                            sys.path.insert(0, str(args.desktop_root))
                            from unittest.mock import patch
                            from core import download_manager
                            from core.eagle_library import EagleLibrary

                            with patch.object(download_manager, "CACHE_DIR", base / "原图缓存"):
                                thumbnail = download_manager.download_to_cache(
                                    first["thumb_url"], source_page=first["page_url"]
                                )
                                original = download_manager.download_best_to_cache(
                                    first["large_url"], source_page=first["page_url"]
                                )
                            assert thumbnail and original
                            with Image.open(thumbnail) as thumb:
                                thumb.verify()
                            with Image.open(original) as full:
                                original_size = full.size
                                full.verify()
                            library_path = base / "红P临时资源库.library"
                            (library_path / "images").mkdir(parents=True)
                            write(library_path / "metadata.json", {"folders": []})
                            write(library_path / "mtime.json", {"all": 0})
                            library = EagleLibrary(str(library_path))
                            library._db_path = str(base / "索引缓存.db")
                            ok, message, saved = library.import_file(
                                original, name="女骑士参考图", url=first["page_url"]
                            )
                            assert ok, message
                            assert Path(saved["filePath"]).read_bytes() == Path(original).read_bytes()
                            assert Path(saved["thumbnail"]).is_file()
                            metadata = json.loads(
                                (library_path / "images" / (saved["id"] + ".info") / "metadata.json").read_text(
                                    encoding="utf-8"
                                )
                            )
                            assert metadata["url"] == first["page_url"]
                            print(
                                json.dumps(
                                    {
                                        "desktop_import": True,
                                        "original_size": original_size,
                                        "thumbnail": True,
                                        "source_preserved": True,
                                    }
                                ),
                                flush=True,
                            )
                        await_next = worker.evaluate(
                            "payload => reader(payload)",
                            {
                                "query": "female knight armor fantasy illustration",
                                "max_items": 12,
                                "continuation": result["continuation"],
                            },
                        )
                        assert await_next["items"], "Live continuation returned no images"
                        assert not {i["thumb_url"] for i in result["items"]} & {
                            i["thumb_url"] for i in await_next["items"]
                        }, "Live batches overlap"
                        print(
                            json.dumps({"live_next": await_next["total"], "diag": await_next.get("diag")}), flush=True
                        )
                        worker.evaluate("() => closeSessions()")
                        return
                    page = ctx.new_page()
                    page.goto("https://www.pinterest.com/search/pins/?q=conflict")
                    page.wait_for_function("document.querySelector('iframe')?.contentWindow != null")
                    page.wait_for_timeout(300)
                    tab_id = worker.evaluate(
                        "async () => (await chrome.tabs.query({url: 'https://www.pinterest.com/*'}))[0].id"
                    )
                    probe = worker.evaluate("id => probe(id)", tab_id)
                    assert "Cannot access a chrome-extension:// URL of different extension" in probe["error"], probe
                    assert probe["title"] == "Pinterest fixture", probe
                    print(json.dumps({"real_browser_probe": probe}, ensure_ascii=False), flush=True)
                    frame_url = page.locator("iframe").get_attribute("src")
                    page.close()
                    if args.probe_only:
                        return

                    def read(payload):
                        return worker.evaluate("payload => reader(payload)", payload)

                    page = ctx.new_page()
                    page.goto("https://www.pinterest.com/search/pins/?q=clean")
                    tab_id = worker.evaluate(
                        "async () => (await chrome.tabs.query({url:'https://www.pinterest.com/*'}))[0].id"
                    )
                    worker.evaluate(
                        "async id => { globalThis.late = new PinterestSession(id, Date.now()+10000); await late.attach(); }",
                        tab_id,
                    )
                    page.evaluate(
                        "src => { const f=document.createElement('iframe'); f.src=src; document.body.appendChild(f); }",
                        frame_url,
                    )
                    page.wait_for_timeout(300)
                    late = worker.evaluate(
                        "async () => ({value: await late.evaluateAsyncFn(async () => document.title), diag: late.readDiagnostics})"
                    )
                    assert late["value"] == "Pinterest fixture" and late["diag"]["failed_stage"] == "evaluate_async", (
                        late
                    )
                    timeout = worker.evaluate(
                        "async id => { const s=new PinterestSession(id,Date.now()+200); s.scripted=true; try { await s.evaluateAsyncFn(() => new Promise(() => {})); } catch(e) { return e.code; } }",
                        tab_id,
                    )
                    assert timeout == "TIMEOUT", timeout
                    page.close()
                    redirected = worker.evaluate(
                        """async url => {
                        const tab = await chrome.tabs.create({url, active:false});
                        try {
                            await new Promise(r => setTimeout(r, 200));
                            const s = new PinterestSession(tab.id, Date.now()+5000);
                            try { await s.attach(); await s.getUrl(); }
                            catch(e) { return e.code; }
                            finally { await s.detach(); }
                        } finally { await chrome.tabs.remove(tab.id); }
                    }""",
                        frame_url,
                    )
                    assert redirected == "EXTENSION_CONFLICT", redirected

                    clean = read({"query": "clean", "max_items": 40})
                    assert clean["diag"]["read_path"] == "cdp", clean["diag"]
                    bookmarks.clear()
                    first = read({"query": "conflict", "max_items": 40})
                    second = read({"query": "conflict", "max_items": 40, "continuation": first["continuation"]})
                    third = read({"query": "conflict", "max_items": 40, "continuation": second["continuation"]})
                    assert [len(batch["items"]) for batch in (first, second, third)] == [40, 40, 40]
                    assert len({item["pin_id"] for batch in (first, second, third) for item in batch["items"]}) == 120
                    assert bookmarks == [[], ["page-two"]], bookmarks
                    assert first["diag"]["read_path"] == "scripting", first["diag"]
                    assert not third["has_more"]
                    for query, code in [
                        ("unauthorized", "AUTH_REQUIRED"),
                        ("blocked", "SITE_BLOCKED"),
                        ("rate_limited", "SITE_BLOCKED"),
                        ("login", "AUTH_REQUIRED"),
                        ("captcha", "CAPTCHA_REQUIRED"),
                    ]:
                        error = worker.evaluate(
                            "async query => { try { await reader({query}); return ''; } catch(e) { return e.code; } }",
                            query,
                        )
                        assert error == code, (query, error)
                    dom = read({"query": "dom", "max_items": 8})
                    assert dom["diag"]["read_path"] == "scripting", dom["diag"]
                    assert len(dom["items"]) == 8, (len(dom["items"]), dom.get("skipped"))
                    rest = read({"query": "dom", "max_items": 8, "continuation": dom["continuation"]})
                    assert len(rest["items"]) == 4, len(rest["items"])
                    assert len({item["url"] for batch in (dom, rest) for item in batch["items"]}) == 12
                    count = worker.evaluate(
                        "async () => { await closeSessions(); return (await chrome.tabs.query({url:'https://www.pinterest.com/*'})).length; }"
                    )
                    assert count == 0, count
                    print(
                        "Browser regression passed: clean CDP; conflict scripting; 120 pins / 2 API requests; HTTP gates; DOM 8+4; tab cleanup."
                    )
                finally:
                    ctx.close()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    main()
