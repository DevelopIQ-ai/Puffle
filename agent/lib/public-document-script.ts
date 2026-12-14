import { DOCUMENT_WINDOW_SOURCE } from "./document-window";

/** Fixed reader code, run inside the verified session computer. No model code,
 * credentials or browser profile is passed to the disposable Chrome process. */
export const PUBLIC_DOCUMENT_SCRIPT = String.raw`
import http.server
import ipaddress
import json
import os
import select
import signal
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.parse
from websockets.sync.client import connect

# The shared windowing function: passages around a phrase or one section.
DOCUMENT_WINDOW_SOURCE = ${JSON.stringify(DOCUMENT_WINDOW_SOURCE)}
DOCUMENT_BYTES = 14000

def document_window_request(window):
    if window is None:
        return None
    find = window.get("find")
    offset = window.get("offset", 0)
    if find is not None and (not isinstance(find, str) or not find.strip() or len(find) > 80):
        raise ValueError("invalid_window")
    if not isinstance(offset, int) or isinstance(offset, bool) or offset < 0:
        raise ValueError("invalid_window")
    return {"find": find.strip() if find else None, "offset": offset}

def fit_document_window(window):
    """Keep whole passages within the byte budget. A dropped passage becomes
    the next offset, so nothing is skipped silently."""
    kept = []
    used = 0
    for passage in window["passages"]:
        size = len(passage["text"].encode("utf-8"))
        if used + size <= DOCUMENT_BYTES:
            kept.append(passage)
            used += size
            continue
        if window["find"] is None and not kept:
            text = passage["text"].encode("utf-8")[:DOCUMENT_BYTES].decode("utf-8", errors="ignore")
            kept.append({"start": passage["start"], "text": text})
            # Offsets are JavaScript string indexes, counted in UTF-16 units.
            window["nextOffset"] = passage["start"] + len(text.encode("utf-16-le")) // 2
        else:
            window["nextOffset"] = passage["start"]
        break
    window["passages"] = kept
    return window

def public_document_url(value):
    url = urllib.parse.urlsplit(value)
    if (url.scheme != "https" or not url.hostname or url.username or url.password
            or url.port not in (None, 443)):
        raise ValueError("public_https_required")
    return url

def public_addresses(host, port):
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(item[4][0]).is_global for item in addresses):
        raise ValueError("private_address")
    return addresses

class PublicDocumentProxy(http.server.ThreadingHTTPServer):
    daemon_threads = True
    def __init__(self):
        super().__init__(("127.0.0.1", 0), PublicDocumentTunnel)
        self.limit = threading.BoundedSemaphore(24)
        self.lock = threading.Lock()
        self.connections = 0
        self.bytes_left = 32 * 1024 * 1024

class PublicDocumentTunnel(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_CONNECT(self):
        if not self.server.limit.acquire(blocking=False):
            self.send_error(429)
            return
        upstream = None
        try:
            with self.server.lock:
                self.server.connections += 1
                if self.server.connections > 150:
                    raise ValueError("request_limit")
            target = public_document_url("https://" + self.path)
            if target.path or target.query or target.fragment:
                raise ValueError("invalid_tunnel")
            # Resolve once and connect to that exact IP. Chrome cannot re-resolve
            # it to a private address after the check; TLS remains end-to-end.
            candidates = public_addresses(target.hostname, 443)
            # Many hosts publish IPv6 on machines without an IPv6 route.
            candidates.sort(key=lambda item: item[0] != socket.AF_INET)
            for family, kind, protocol, _, address in candidates[:4]:
                candidate = socket.socket(family, kind, protocol)
                candidate.settimeout(3)
                try:
                    candidate.connect(address)
                    upstream = candidate
                    break
                except OSError:
                    candidate.close()
            if upstream is None:
                raise ValueError("unreachable")
            self.send_response(200)
            self.end_headers()
            deadline = time.monotonic() + 35
            while time.monotonic() < deadline:
                readable, _, _ = select.select([self.connection, upstream], [], [], 1)
                for source in readable:
                    data = source.recv(65536)
                    if not data:
                        return
                    with self.server.lock:
                        self.server.bytes_left -= len(data)
                        if self.server.bytes_left < 0:
                            return
                    (upstream if source is self.connection else self.connection).sendall(data)
        except Exception:
            # Never put a hostname or provider response into an error result.
            pass
        finally:
            if upstream is not None:
                upstream.close()
            self.close_connection = True
            self.server.limit.release()

    def do_GET(self):
        self.send_error(403)

def render_public_document(url, timeout=30, chrome="google-chrome", window=None):
    public_document_url(url)
    window = document_window_request(window)
    window_call = "null" if window is None else "(" + DOCUMENT_WINDOW_SOURCE + ")(text, " + json.dumps(window) + ")"
    previous_signal = signal.getsignal(signal.SIGTERM)
    def interrupted(*args):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, interrupted)
    proxy = PublicDocumentProxy()
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    process = None
    profile = tempfile.mkdtemp(prefix="puffle-public-doc-")
    deadline = time.monotonic() + min(max(timeout, 5), 45)
    try:
        # No session cookies, saved passwords, extensions or runtime secrets.
        env = {key: os.environ[key] for key in ("PATH", "LANG", "LD_LIBRARY_PATH") if key in os.environ}
        env["HOME"] = profile
        process = subprocess.Popen([
            chrome, "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
            "--no-first-run", "--no-default-browser-check", "--disable-extensions",
            "--disable-background-networking", "--disable-sync", "--disable-quic",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--proxy-server=http://127.0.0.1:" + str(proxy.server_port),
            "--proxy-bypass-list=<-loopback>", "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1", "--user-data-dir=" + profile,
            "about:blank"
        ], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        port_file = os.path.join(profile, "DevToolsActivePort")
        while not os.path.exists(port_file):
            if process.poll() is not None or time.monotonic() >= deadline:
                raise TimeoutError("browser_start_failed")
            time.sleep(0.05)
        with open(port_file) as handle:
            port, ws_path = handle.read().splitlines()[:2]
        with connect("ws://127.0.0.1:" + port + ws_path, proxy=None, open_timeout=5, max_size=1024*1024) as ws:
            sequence = 0
            session = None
            document_status = None
            def command(method, params=None):
                nonlocal sequence, document_status
                sequence += 1
                message = {"id": sequence, "method": method, "params": params or {}}
                if session:
                    message["sessionId"] = session
                ws.send(json.dumps(message))
                while time.monotonic() < deadline:
                    result = json.loads(ws.recv(timeout=max(0.1, deadline-time.monotonic())))
                    if result.get("method") == "Network.responseReceived" and result.get("sessionId") == session:
                        event = result["params"]
                        if event.get("type") == "Document" and event.get("frameId") == target:
                            document_status = event["response"]["status"]
                    if result.get("id") == sequence:
                        if "error" in result:
                            raise ValueError("browser_command_failed")
                        return result.get("result", {})
                raise TimeoutError("render_timeout")
            target = command("Target.createTarget", {"url": "about:blank"})["targetId"]
            session = command("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
            command("Page.enable")
            command("Network.enable")
            # No downloads or programmatic form interaction.
            command("Browser.setDownloadBehavior", {"behavior": "deny"})
            navigated = command("Page.navigate", {"url": url})
            if navigated.get("errorText"):
                raise ValueError("navigation_failed")
            target = navigated["frameId"]
            last = None
            stable_since = time.monotonic()
            started = stable_since
            while time.monotonic() < deadline:
                result = command("Runtime.evaluate", {"expression": """(() => { const text = document.body?.innerText || ''; return JSON.stringify({
                    url: location.href, title: document.title, ready: document.readyState,
                    content: text.slice(0, 18000), length: text.length,
                    truncated: text.length > 18000,
                    window: """ + window_call + """,
                    links: Array.from(document.querySelectorAll('a[href]'))
                      .filter(a => a.innerText.trim() && a.getClientRects().length)
                      .slice(0, 40).map(a => ({text: a.innerText.trim().slice(0,120), url: a.href.slice(0,2048)}))
                }); })()""", "returnByValue": True})
                page = json.loads(result["result"]["value"])
                public_document_url(page["url"])
                if (page["content"], page["length"]) != last:
                    last = (page["content"], page["length"])
                    stable_since = time.monotonic()
                if ((page["ready"] == "complete" or len(page["content"]) >= 200) and time.monotonic()-started >= 4
                        and time.monotonic()-stable_since >= 1.5):
                    if document_status is None or document_status >= 400:
                        return {"ok": False, "code": "http_error", "status": document_status}
                    page.pop("ready")
                    page.pop("length")
                    if window is None:
                        page.pop("window")
                    else:
                        # A window replaces the opening text and page links.
                        page["window"] = fit_document_window(page["window"])
                        page["content"] = ""
                        page["links"] = []
                    encoded = page["content"].encode("utf-8")
                    page["truncated"] = page["truncated"] or len(encoded) > 14000
                    page["content"] = encoded[:14000].decode("utf-8", errors="ignore")
                    page["title"] = page["title"][:200]
                    while len(json.dumps(page, ensure_ascii=False).encode("utf-8")) > 21000 and page["links"]:
                        page["links"].pop()
                        page["truncated"] = True
                    page["status"] = document_status
                    page["ok"] = True
                    return page
                time.sleep(0.25)
            raise TimeoutError("render_timeout")
    except Exception:
        return {"ok": False, "code": "render_failed"}
    finally:
        if process is not None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
        proxy.shutdown()
        proxy.server_close()
        shutil.rmtree(profile, ignore_errors=True)
        signal.signal(signal.SIGTERM, previous_signal)
`;
