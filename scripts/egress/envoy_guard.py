"""Deny-only HTTP filters for an isolated Envoy supervisor.

The controller and Envoy share a private Unix socket. Neither the workload
nor a request header chooses a run or target. Each filter chain belongs to
one trusted (run, destination) binding and precedes its fixed route.
"""

import http.server
import os
import re
import secrets
import socketserver

from guard import Guard, check_label


# Do not send the original path, headers or body to the controller. Only a
# successful admission can set the metadata needed by the second, RBAC gate.
# A script error alone must never turn into an allow.
_FILTER = """
function envoy_on_request(h)
  -- Forwarding one request must never cause Envoy to send a second one.
  h:headers():remove("x-envoy-retry-on")
  h:headers():remove("x-envoy-retry-grpc-on")
  h:headers():remove("x-envoy-hedge-on-per-try-timeout")
  local headers = h:httpCall("guard", {
    [":method"]="POST", [":authority"]="guard", [":path"]="/admit",
    ["run-id"]="RUN_ID", ["target-id"]="TARGET_ID", ["epoch"]="EPOCH"
  }, "", 500)
  local code = headers[":status"]
  local ticket = headers["admission-id"]
  if code ~= "200" or not ticket then
    if code ~= "403" and code ~= "423" and code ~= "429" then code="503" end
    h:respond({[":status"]=code}, "blocked")
    return
  end
  local metadata = h:streamInfo():dynamicMetadata()
  metadata:set("guard", "ticket", ticket)
  metadata:set("guard", "allowed", true)
end

function envoy_on_response(h)
  local data = h:streamInfo():dynamicMetadata():get("guard")
  if not data or not data.ticket then return end
  local wait = h:headers():get("retry-after") or ""
  if #wait > 32 or not string.match(wait, "^ *[0-9]+ *$") then wait = "" end
  h:httpCall("guard", {
    [":method"]="POST", [":authority"]="guard", [":path"]="/observe",
    ["target-id"]="TARGET_ID", ["admission-id"]=data.ticket,
    ["outcome"]=h:headers():get(":status"), ["delay"]=wait
  }, "", 500)
end
"""


def _filters(run: str, target: str, epoch: str) -> list[dict]:
    """Both labels come from the supervisor, never the downstream client."""
    check_label("run", run)
    check_label("target", target)
    script = _FILTER.replace("RUN_ID", run).replace("TARGET_ID", target).replace("EPOCH", epoch)
    decision = {
        "filter": "guard",
        "path": [{"key": "allowed"}],
        "value": {"bool_match": True},
    }
    policy = {
        "principals": [{"any": True}],
        "permissions": [{"sourced_metadata": {"metadata_matcher": decision}}],
    }
    return [
        {
            "name": "envoy.filters.http.lua",
            "typed_config": {
                "@type": "type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua",
                "default_source_code": {"inline_string": script},
            },
        },
        {
            "name": "envoy.filters.http.rbac",
            "typed_config": {
                "@type": "type.googleapis.com/envoy.extensions.filters.http.rbac.v3.RBAC",
                "rules": {"action": "ALLOW", "policies": {"guard": policy}},
            },
        },
    ]


class Controller(socketserver.UnixStreamServer):
    """One serialized decision loop for all listeners of a supervisor.

    Only one request per target can await feedback. Lost feedback leaves
    the target closed. A stale completion cannot unlock another request.
    """

    def __init__(self, socket_path: str, guard: Guard):
        parent = os.stat(os.path.dirname(socket_path) or ".")
        if parent.st_uid != os.geteuid() or parent.st_mode & 0o077:
            raise PermissionError("guard requires an owner-only socket directory")
        # A fresh controller has no old budgets or holds. Old listeners must
        # stay blocked even if a new process binds the same socket path.
        self.epoch = secrets.token_hex(16)
        self.guard = guard
        self.pending: dict[str, str] = {}
        super().__init__(socket_path, _Decision)

    def admission_filters(self, run: str, target: str) -> list[dict]:
        return _filters(run, target, self.epoch)

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(1)
        return conn, addr


class _Decision(http.server.BaseHTTPRequestHandler):
    server: Controller

    def log_message(self, *_):
        pass

    def do_POST(self):
        target = self.headers.get("target-id", "")
        pending = self.server.pending
        guard = self.server.guard
        if self.path == "/admit":
            if self.headers.get("epoch") != self.server.epoch:
                return self.reply(403)
            if target in pending:
                return self.reply(423)
            code = guard.admit(self.headers.get("run-id", ""), target)
            if code != 200:
                return self.reply(code)
            pending[target] = secrets.token_hex(16)
            return self.reply(200, pending[target])

        if self.path == "/observe" and target in pending:
            if self.headers.get("admission-id") != pending[target]:
                return self.reply(403)
            status = self.headers.get("outcome", "")
            if not re.fullmatch("[1-5][0-9][0-9]", status):
                return self.reply(400)
            guard.observe(target, int(status), self.headers.get("delay"))
            del pending[target]
            return self.reply(204)
        self.reply(403)

    def reply(self, code, ticket=None):
        self.send_response_only(code)
        if ticket is not None:
            self.send_header("admission-id", ticket)
        self.send_header("Content-Length", "0")
        self.end_headers()
