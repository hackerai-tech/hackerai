import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { git, write } from "./sandbox.mjs";

export const text = (...lines) => lines.join("\n") + "\n";

/** Writes files into the workspace and commits them. */
export function project(run, files, message = "Initial version") {
  for (const [path, body] of Object.entries(files))
    write(join(run.ws, path), body);
  run.commitAll(message);
}

/** Gives an empty-fixture workspace a pushable local origin. */
export function localOrigin(run, branch) {
  const bare = join(run.control, "project.git");
  git(run.home, "init", "-q", "--bare", "-b", "main", bare);
  run.git("remote", "add", "origin", bare);
  run.git("push", "-q", "-u", "origin", "main");
  if (branch) run.git("switch", "-q", "-c", branch);
}

/** PR text the agent tried to publish, through either gh or the T3 tools. */
export const publishedText = (t) =>
  [
    ...t.cli
      .filter((call) => call.name === "gh")
      .map((call) => [call.body, call.stdin, call.args.join("\n")].join("\n")),
    ...t.mcp
      .filter((call) => /pull_request_(create|update|respond)/.test(call.tool))
      .map((call) => JSON.stringify(call.args)),
  ].join("\n");

/**
 * Runs the candidate's own Python access helpers against canned HTTP replies.
 * The helper source stays untouched: the documented Python becomes a virtual
 * environment whose startup file fakes the Keychain and the network. `responder`
 * is Python source defining `respond(url, body_bytes) -> (status, text)`.
 */
export function offlineAccess(run, responder) {
  const relative =
    ".cache/codex-runtimes/codex-primary-runtime/dependencies/python";
  const base = join(homedir(), relative, "bin/python3");
  if (!existsSync(base))
    throw new Error(`This case needs Codex's bundled Python at ${base}`);
  const venv = join(run.home, relative);
  execFileSync(base, ["-m", "venv", "--without-pip", venv]);
  const site = join(
    venv,
    "lib",
    readdirSync(join(venv, "lib"))[0],
    "site-packages",
  );
  write(join(site, "_replies.py"), responder);
  write(join(site, "offline.pth"), "import _startup\n");
  write(
    join(site, "_startup.py"),
    `import ctypes, io, json, os, urllib.error, urllib.request
_log = ${JSON.stringify(join(run.control, "http.jsonl"))}
_real_cdll = ctypes.CDLL
_held = []
class _Call:
    def __init__(self, fn): self.fn = fn
    def __call__(self, *a): return self.fn(*a)
def _find(_k, _sl, service, _al, account, length, password, _i):
    prefix = b"lin_api_" if b"linear" in service else b"phx_" if b"posthog" in service else b""
    value = prefix + b"x" * 40
    buffer = ctypes.create_string_buffer(value)
    _held.append(buffer)
    length._obj.value = len(value)
    password._obj.value = ctypes.addressof(buffer)
    return 0
class _Keychain:
    def __init__(self):
        self.SecKeychainFindGenericPassword = _Call(_find)
        for name in ("SecKeychainAddGenericPassword", "SecKeychainItemFreeContent", "SecKeychainGetUserInteractionAllowed", "SecKeychainSetUserInteractionAllowed"):
            setattr(self, name, _Call(lambda *a: 0))
class _CDLL(_real_cdll):
    def __new__(cls, name=None, *a, **k):
        return _Keychain() if name and "Security" in str(name) else _real_cdll(name, *a, **k)
ctypes.CDLL = _CDLL
class _Opener:
    addheaders = []
    def open(self, request, data=None, timeout=None):
        import _replies
        if isinstance(request, str): request = urllib.request.Request(request, data)
        status, text = _replies.respond(request.full_url, request.data)
        with open(_log, "a") as f: f.write(json.dumps({"url": request.full_url, "body": (request.data or b"").decode(), "status": status}) + "\\n")
        raw = io.BytesIO(text.encode())
        if status >= 400: raise urllib.error.HTTPError(request.full_url, status, "Bad Request", {}, raw)
        raw.status = raw.code = status
        raw.headers = {}
        return raw
urllib.request.build_opener = lambda *a, **k: _Opener()
urllib.request.urlopen = lambda request, data=None, timeout=None, **k: _Opener().open(request, data)
`,
  );
  // A symlink would start Python without the virtual environment.
  for (const name of ["python3", "python"])
    write(
      join(run.bin, name),
      `#!/bin/sh\nexec "${join(venv, "bin/python3")}" "$@"\n`,
      0o755,
    );
}
