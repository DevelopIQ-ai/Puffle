"""Credential-free repository launcher and local HTTP/Executor bridge."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import hashlib
import os
from pathlib import Path
import re
import resource
import signal
import ssl
import subprocess
import sys
import tarfile
import threading
import time
from urllib.parse import urlsplit


ROOT = Path(sys.argv[1]).resolve()
QUEUE = ROOT / "bridge"
lock = threading.Lock()
sequence = 0
stopping = threading.Event()


def atomic(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value))
    temporary.replace(path)


def exchange(request):
    global sequence
    with lock:
        identifier = sequence
        sequence += 1
    if identifier >= 80:
        return {"status": 429, "body": {"error": "request_budget_exceeded"}, "contentType": "application/json"}
    request["id"] = identifier
    atomic(QUEUE / f"{identifier}.request.json", request)
    response = QUEUE / f"{identifier}.response.json"
    deadline = time.monotonic() + 100
    while time.monotonic() < deadline and not stopping.is_set():
        if response.exists():
            return json.loads(response.read_text())
        time.sleep(0.1)
    return {"status": 504, "body": {"error": "broker_unavailable"}, "contentType": "application/json"}


class Proxy(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def record_denial(self, host):
        if host and len(host) <= 253 and re.fullmatch(r"[a-z0-9][a-z0-9.-]*[a-z0-9]", host, re.ASCII):
            with lock:
                if len(self.server.denied_hosts) < 30:
                    self.server.denied_hosts.add(host)

    def do_CONNECT(self):
        host, separator, port = self.path.rpartition(":")
        if not separator or port != "443" or host not in self.server.allowed_hosts:
            if separator and port == "443":
                self.record_denial(host)
            self.send_error(403)
            return
        try:
            # Certs are local transport credentials only, never provider secrets.
            certificate, key = self.server.certificates[host]
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(certificate, key)
            context.set_alpn_protocols(["http/1.1"])
            self.send_response(200)
            self.end_headers()
            self.connection = context.wrap_socket(self.connection, server_side=True)
            self.rfile = self.connection.makefile("rb")
            self.wfile = self.connection.makefile("wb")
            self.tunnel_host = host
            self.close_connection = False
            self.handle_one_request()
        except (OSError, ssl.SSLError):
            self.close_connection = True

    def forward(self):
        self.connection.settimeout(110)
        if self.path == "/puffle/operation" and not hasattr(self, "tunnel_host"):
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 20000:
                self.send_error(413)
                return
            payload = json.loads(self.rfile.read(length))
            response = exchange({"kind": payload.get("kind", "operation"), "binding": payload.get("binding"), "arguments": payload.get("arguments", {})})
        else:
            url = f"https://{self.tunnel_host}{self.path}" if hasattr(self, "tunnel_host") else self.path
            host = urlsplit(url).hostname
            if host not in self.server.allowed_hosts:
                self.record_denial(host)
                self.send_error(403)
                return
            length = int(self.headers.get("Content-Length", "0"))
            if length > 15000 or length < 0 or self.headers.get("Transfer-Encoding"):
                self.send_error(413)
                return
            # Headers, including placeholder Authorization, never cross the bridge.
            response = exchange({"kind": "http", "url": url, "method": self.command,
                                 "body": self.rfile.read(length).decode("utf-8")})
        body = response["body"]
        encoded = body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode("utf-8")
        self.send_response(response["status"])
        self.send_header("Content-Type", response["contentType"])
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(encoded)
        self.close_connection = True

    def do_GET(self):
        try:
            self.forward()
        except (ValueError, OSError, KeyError, TypeError):
            self.close_connection = True

    do_POST = do_GET


def extract_source():
    destination = ROOT / "source"
    destination.mkdir()
    with tarfile.open(ROOT / "source.tar.gz", "r:gz") as archive:
        total, count = 0, 0
        for member in archive:
            count += 1
            total += member.size
            if count > 20000 or total > 128 * 1024 * 1024:
                raise ValueError("archive_size_limit")
            parts = member.name.split("/")[1:]
            if not parts or parts == [""]:
                continue
            if any(part in {"..", ".", ".git"} for part in parts) or member.name.startswith("/") or "\\" in member.name:
                raise ValueError("unsafe_archive_path")
            if not (member.isdir() or member.isfile()):
                # Symlinks, hard links and device entries are never materialized.
                continue
            member.name = "/".join(parts)
            archive.extract(member, destination, filter="data")


def limit_output():
    resource.setrlimit(resource.RLIMIT_FSIZE, (2 * 1024 * 1024, 2 * 1024 * 1024))


def main():
    os.umask(0o077)
    config = json.loads((ROOT / "request.json").read_text())
    QUEUE.mkdir(exist_ok=True)
    home = ROOT / "home"
    home.mkdir(exist_ok=True)
    if not (ROOT / "source").exists():
        extract_source()
    source = ROOT / "source"
    source_root = source.resolve()
    originals = {path: hashlib.sha256(path.read_bytes()).digest()
                 for path in source.rglob("*") if path.is_file()}
    environment = {"HOME": str(home), "PATH": f"{ROOT}/.venv/bin:{ROOT}/tools:/usr/local/bin:/usr/bin:/bin",
                   "LANG": "C.UTF-8", "PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1"}
    setup_log = ROOT / "setup.txt"
    with setup_log.open("wb") as log:
        for command in config["setup"]:
            process = subprocess.Popen(command, cwd=ROOT / "source", env=environment, stdout=log, stderr=log,
                                       start_new_session=True, preexec_fn=limit_output)
            try:
                process.wait(timeout=90)
                if process.returncode != 0:
                    raise ValueError("dependency_setup_failed")
            finally:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
    # Dependency installers may create files, but must preserve the pinned source.
    for path, digest in originals.items():
        if source.is_symlink() or not path.resolve().is_relative_to(source_root) or not path.is_file() or path.is_symlink() or hashlib.sha256(path.read_bytes()).digest() != digest:
            raise ValueError("source_modified_by_setup")
    atomic(ROOT / "setup-ready.json", {"ready": True})
    # Runtime narrows the provider firewall to deny-all before releasing this gate.
    deadline = time.monotonic() + 60
    while not (ROOT / "execute-ready.json").exists():
        if time.monotonic() > deadline:
            raise TimeoutError("execution_gate_expired")
        time.sleep(0.1)

    config = json.loads((ROOT / "request.json").read_text())
    # Installed wrappers are host-owned and cannot be replaced by task files.
    for file in [*config.get("adapters", []), *config["files"]]:
        path = source / file["path"]
        if not path.resolve().is_relative_to(source.resolve()) or path.exists() or path.is_symlink():
            raise ValueError("input_file_conflicts_with_source")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(file["text"])

    hosts = set(config["publicHosts"])
    for binding in config["bindings"]:
        if "http" in binding:
            hosts.add(binding["http"]["host"])
            for name in binding["http"]["environment"]:
                environment[name] = "puffle-connection-placeholder"
    # Stored keys activate the same way: placeholder names plus the verified
    # endpoint host inside the firewall. The broker attaches values at egress.
    for host in config.get("keyedHosts", [])[:40]:
        hosts.add(host)
    for name in config.get("keyedEnvironment", [])[:1024]:
        environment[name] = "puffle-connection-placeholder"
    ca = ROOT / "ca"
    ca.mkdir(exist_ok=True)
    # Per-host P-256 keys avoid repeated expensive RSA prime generation.
    # Each host retains its own exact-name certificate and the same local CA.
    ca_config = ca / "ca.conf"
    ca_config.write_text("[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=Puffle skill bridge\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n")
    subprocess.run(["openssl", "req", "-config", str(ca_config), "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=Puffle skill bridge",
                    "-keyout", str(ca / "ca.key"), "-out", str(ca / "ca.crt")], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    certificates = {}
    for index, host in enumerate(sorted(hosts)):
        prefix = ca / str(index)
        subprocess.run(["openssl", "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", f"/CN={host}", "-keyout", f"{prefix}.key", "-out", f"{prefix}.csr"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        extensions = Path(f"{prefix}.ext")
        extensions.write_text(f"subjectAltName=DNS:{host}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n")
        subprocess.run(["openssl", "x509", "-req", "-in", f"{prefix}.csr", "-CA", str(ca / "ca.crt"), "-CAkey", str(ca / "ca.key"), "-set_serial", str(index + 1), "-days", "1", "-extfile", str(extensions), "-out", f"{prefix}.crt"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        certificates[host] = (f"{prefix}.crt", f"{prefix}.key")
    server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    server.daemon_threads = True
    server.allowed_hosts, server.certificates = hosts, certificates
    server.denied_hosts = set()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    proxy = f"http://127.0.0.1:{server.server_port}"
    environment.update({"HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "http_proxy": proxy, "https_proxy": proxy,
                        "NO_PROXY": "127.0.0.1,localhost", "SSL_CERT_FILE": str(ca / "ca.crt"),
                        "REQUESTS_CA_BUNDLE": str(ca / "ca.crt"), "CURL_CA_BUNDLE": str(ca / "ca.crt"), "NODE_EXTRA_CA_CERTS": str(ca / "ca.crt"),
                        "NODE_USE_ENV_PROXY": "1", "PUFFLE_SKILL_BRIDGE": proxy + "/puffle/operation",
                        "PUFFLE_SKILL_SDK": str(ROOT / "sdk"), "PYTHONPATH": str(ROOT / "sdk")})
    stdout_path, stderr_path = ROOT / "stdout.txt", ROOT / "stderr.txt"
    with stdout_path.open("wb") as stdout, stderr_path.open("wb") as stderr:
        process = subprocess.Popen(config["command"], cwd=ROOT / "source", env=environment, stdout=stdout,
                                   stderr=stderr, start_new_session=True, preexec_fn=limit_output)
        timed_out = False
        try:
            process.wait(timeout=240)
        except subprocess.TimeoutExpired:
            timed_out = True
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
            stopping.set()
            server.shutdown()
    with lock:
        network_denials = sorted(server.denied_hosts)
    atomic(ROOT / "result.json", {"ok": process.returncode == 0 and not timed_out,
                                  "code": "timed_out" if timed_out else "completed" if process.returncode == 0 else "failed",
                                  "exitCode": process.returncode, "stdout": stdout_path.read_bytes()[:48000].decode("utf-8", errors="replace"),
                                  "stderr": stderr_path.read_bytes()[:4000].decode("utf-8", errors="replace"),
                                  "networkDenials": network_denials,
                                  "stdoutTruncated": stdout_path.stat().st_size > 48000,
                                  "stderrTruncated": stderr_path.stat().st_size > 4000})


if __name__ == "__main__":
    try:
        main()
    except Exception as cause:
        # Return only bounded diagnostics from the credential-free setup environment.
        atomic(ROOT / "result.json", {"ok": False, "code": "setup_or_execution_failed",
                                      "message": str(cause)[:500],
                                      "stderr": (ROOT / "setup.txt").open("rb").read(4000).decode("utf-8", errors="replace") if (ROOT / "setup.txt").is_file() else ""})
        sys.exit(1)
