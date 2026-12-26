"""Verify the guard with a real Envoy and a private TLS fixture, offline."""

import http.client
import http.server
import json
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from envoy_guard import Controller  # noqa: E402
from guard import Guard  # noqa: E402


class Target(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.hits.append(self.path)
        self.send_response({"/busy": 429, "/down": 503}.get(self.path, 200))
        if self.path == "/busy":
            self.send_header("Retry-After", "10")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *_):
        pass


class Client(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(4)
        self.sock.connect(self.host)


def cluster(name, address):
    endpoint = {"endpoint": {"address": address}}
    return {
        "name": name,
        "connect_timeout": "0.5s",
        "load_assignment": {"cluster_name": name, "endpoints": [{"lb_endpoints": [endpoint]}]},
    }


def listener(path, run, target, controller):
    filters = controller.admission_filters(run, target)
    filters.append({
        "name": "envoy.filters.http.router",
        "typed_config": {"@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router"},
    })
    host = {
        "name": "fixture", "domains": ["fixture.test"],
        "routes": [{"match": {"prefix": "/"}, "route": {"cluster": "fixture"}}],
    }
    manager = {
        "name": "envoy.filters.network.http_connection_manager",
        "typed_config": {
            "@type": "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
            "stat_prefix": "fixture",
            "route_config": {"name": "test", "virtual_hosts": [host]},
            "http_filters": filters,
        },
    }
    return {
        "name": run + target,
        "address": {"pipe": {"path": path}},
        "filter_chains": [{"filters": [manager]}],
    }


class TestEnvoyGuard(unittest.TestCase):
    def serve(self, server):
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        cert, key = root / "cert.pem", root / "key.pem"
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-days", "1", "-subj", "/CN=fixture.test", "-addext", "subjectAltName=DNS:fixture.test",
            "-keyout", key, "-out", cert,
        ], check=True, stderr=subprocess.DEVNULL)
        self.target = http.server.HTTPServer(("127.0.0.1", 0), Target)
        self.target.hits = []
        tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        tls.minimum_version = ssl.TLSVersion.TLSv1_2
        tls.load_cert_chain(cert, key)
        self.target.socket = tls.wrap_socket(self.target.socket, server_side=True)
        self.serve(self.target)
        upstream = cluster("fixture", {"socket_address": {
            "address": "127.0.0.1", "port_value": self.target.server_port,
        }})
        upstream["transport_socket"] = {
            "name": "envoy.transport_sockets.tls",
            "typed_config": {
                "@type": "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext",
                "sni": "fixture.test",
                "common_tls_context": {"validation_context": {"trusted_ca": {"filename": str(cert)}}},
            },
        }
        self.now = 0
        self.guard = Guard({"a": {"x", "y"}, "b": {"x"}}, run_limit=2,
                           target_limit=3, window_seconds=60, clock=lambda: self.now)
        path = str(root / "guard")
        self.controller = Controller(path, self.guard)
        self.serve(self.controller)
        listeners = []
        self.clients = {}
        for pair in ("ax", "ay", "bx", "by"):
            sock = str(root / pair)
            listeners.append(listener(sock, *pair, self.controller))
            self.clients[pair] = Client(sock)
            self.addCleanup(self.clients[pair].close)
        config = root / "envoy.json"
        config.write_text(json.dumps({"static_resources": {
            "listeners": listeners,
            "clusters": [cluster("guard", {"pipe": {"path": path}}), upstream],
        }}))
        envoy = subprocess.Popen(["envoy", "-c", config, "--concurrency", "2", "-l", "warning"])
        self.addCleanup(envoy.wait, timeout=5)
        self.addCleanup(envoy.terminate)
        deadline = time.monotonic() + 10
        while not all(Path(c.host).exists() for c in self.clients.values()):
            if envoy.poll() is not None or time.monotonic() > deadline:
                self.fail("Envoy listeners did not start")
            time.sleep(0.03)

    def check(self, pair, expected, path="/", *, forwarded=False):
        before = len(self.target.hits)
        client = self.clients[pair]
        client.request("GET", path, headers={
            "Host": "fixture.test", "run-id": "a", "target-id": "x", "x-envoy-retry-on": "5xx",
        })
        response = client.getresponse()
        response.read()
        self.assertEqual(response.status, expected, (pair, path))
        self.assertEqual(self.target.hits[before:], [path] if forwarded else [])

    def test_limits_and_target_holds(self):
        self.check("by", 403)  # Client headers cannot override the socket binding.
        self.check("ax", 200, forwarded=True)
        self.check("ax", 200, forwarded=True)
        self.check("ay", 429)  # First run spent its budget on x.
        self.check("bx", 200, forwarded=True)
        self.check("bx", 429)  # Shared x limit, despite remaining run budget.
        self.now = 60
        self.check("ax", 429, "/busy", forwarded=True)
        self.check("bx", 423)
        self.check("ay", 200, forwarded=True)
        self.now += 10
        self.check("bx", 503, "/down", forwarded=True)
        self.now += 60
        self.check("ax", 423)
        self.guard.clear_hold("x")
        self.guard.pause("a")
        self.check("ax", 423)
        self.check("bx", 200, forwarded=True)
        self.guard.resume("a")
        self.check("ax", 200, forwarded=True)
        self.controller.shutdown()
        self.controller.server_close()
        self.check("ax", 503)
        path = self.controller.server_address
        os.unlink(path)
        replacement = Guard({"a": {"x"}}, run_limit=2, target_limit=2, window_seconds=60)
        self.serve(Controller(path, replacement))
        self.check("ax", 403)  # Fresh budgets cannot silently reopen old listeners.

    def test_missing_feedback_holds_only_that_destination(self):
        # Model loss between an upstream response and the controller.
        observe = self.guard.observe

        def drop_feedback(target, status, delay):
            if target == "x":
                raise TimeoutError("injected loss")
            observe(target, status, delay)

        self.guard.observe = drop_feedback
        self.controller.handle_error = lambda *_: None
        self.check("ax", 200, forwarded=True)
        self.check("bx", 423)
        self.check("ay", 200, forwarded=True)

    def test_stale_completion_cannot_release_a_new_pending_request(self):
        pending = self.controller.pending
        pending["x"] = "new"
        client = Client(self.controller.server_address)
        self.addCleanup(client.close)
        client.request("POST", "/observe", headers={
            "target-id": "x", "admission-id": "old", "outcome": "200",
        })
        self.assertEqual(client.getresponse().status, 403)
        self.check("bx", 423)


if __name__ == "__main__":
    unittest.main()
