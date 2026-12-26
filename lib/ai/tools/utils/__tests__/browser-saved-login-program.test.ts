import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  brokerBrowserCommand,
  browserSessionCommand,
  savedLoginCommand,
} from "../browser-session-program";
import type { ProtectedBrowserAction } from "../browser-sessions";
import { browserStateValues } from "@/lib/saved-logins/browser-state";
import {
  SAVED_LOGIN_REDACTION,
  SavedLoginRedactor,
} from "@/lib/saved-logins/shared/redactor";

// A fake CLI records each call, the transfer file it was handed and the
// modes it saw, so the Python actions can be checked without a browser.
const FAKE_CLI = String.raw`
const fs = require('node:fs'), path = require('node:path');
const bin = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
const at = (name) => args.indexOf(name);
const record = { args, restoreSave: process.env.AGENT_BROWSER_RESTORE_SAVE,
  hasState: 'HACKERAI_SAVED_LOGIN_STATE' in process.env,
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    key.startsWith('AGENT_BROWSER_') || key.toLowerCase().includes('proxy'))) };
const state = at('state');
if (process.env.FAKE_NAVIGATION) {
  const { spawnSync } = require('node:child_process');
  const root = path.dirname(process.env.AGENT_BROWSER_SOCKET_DIR);
  fs.closeSync(fs.openSync(path.join(process.env.AGENT_BROWSER_SOCKET_DIR,args[1]+'.sock'),'a'));
  const lock = spawnSync('python3',['-c',
    "import fcntl,sys; f=open(sys.argv[1],'a'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)",
    path.join(root,'gate.lock')]);
  record.locked = lock.status === 1;
  const current = path.join(bin,'current-url');
  const readyLoads = path.join(bin,'ready-loads');
  const [op, arg] = args.slice(2);
  // A browser that dies during an action fails that command and every later one.
  const crashed = path.join(bin,'crashed');
  if (op === 'hover' && process.env.FAKE_CRASH) fs.writeFileSync(crashed,'');
  if (fs.existsSync(crashed)) {
    fs.appendFileSync(path.join(bin, 'calls'), JSON.stringify(record)+'\n');
    process.exit(1);
  }
  if(op==="batch") record.batch=JSON.parse(fs.readFileSync(0,"utf8"));
  if(op==="click" && process.env.FAKE_ACTION_ERROR){
    process.stderr.write(process.env.FAKE_ACTION_ERROR);
    process.exit(1);
  }
  // The site answers this command by changing its cookies, storage and page.
  if (process.env.FAKE_ROTATE_ON === op) {
    fs.writeFileSync(path.join(bin,'site.json'),process.env.FAKE_SITE);
    fs.writeFileSync(path.join(bin,'page-text'),process.env.FAKE_PAGE);
  }
  const page = fs.existsSync(path.join(bin,'page-text'))
    ? fs.readFileSync(path.join(bin,'page-text'),'utf8') : '';
  // expiry-site.json describes a site that signs the user out between two actions.
  const siteFile = path.join(bin,'expiry-site.json');
  const site = fs.existsSync(siteFile) ? JSON.parse(fs.readFileSync(siteFile,'utf8')) : null;
  const requested = op === 'reload' && site ? fs.readFileSync(current,'utf8') : arg;
  const target = site ? site.redirects?.[requested] ?? requested : process.env.FAKE_NAVIGATION;
  const otherTab = path.join(bin,'other-tab-url');
  if (op === 'tab' && arg === 'list')
    process.stdout.write(site?.unreadable ? 'unknown' : '  [t1] Popup - about:blank\n→ [t3] Page - ' + fs.readFileSync(current,'utf8') + '\n');
  if (op === 'tab' && arg === 'new') {
    fs.copyFileSync(current,otherTab);
    fs.writeFileSync(current,'about:blank');
  }
  // Closing a tab does not return to the page that was active before it.
  if (op === 'tab' && arg === 'close') fs.writeFileSync(current,'about:blank');
  if (op === 'tab' && arg === 't3') fs.renameSync(otherTab,current);
  if (op === 'get' && arg === 'count')
    process.stdout.write(site?.unreadable ? 'unknown' : site?.passwords?.includes(fs.readFileSync(current,'utf8')) ? '1' : '0');
  if (op === 'cookies')
    process.stdout.write(site?.unreadable ? 'unknown' : JSON.stringify({ success:true, data:{ cookies:(site?.cookies ?? []).map(name => ({ name })) } }));
  if (op === 'eval' && site?.statuses) {
    const code = site.statuses[fs.readFileSync(current,'utf8')];
    if (code !== undefined) process.stdout.write(String(code));
  }
  const ext = process.env.AGENT_BROWSER_EXTENSIONS;
  const previous = path.join(bin,'previous-url');
  if (op === 'back' && fs.existsSync(previous))
    fs.copyFileSync(previous,current);
  if (op === 'open' && arg.startsWith('http') && fs.existsSync(current))
    fs.copyFileSync(current,previous);
  if (op === 'open' || op === 'dblclick' || (op === 'reload' && site)) {
    // Simulate Chromium evaluating the installed static rules at each document
    // request. The ledger records only requests that would reach the server.
    const rules = ext ? JSON.parse(fs.readFileSync(path.join(ext,'rules.json'),'utf8')) : [];
    const requests = op === 'dblclick' ? [] : [requested];
    if (op === 'dblclick' || requested.startsWith('http')) requests.push(target);
    record.sent = [];
    for (const url of requests) {
      if (url.startsWith('http')) {
        const rule = rules.filter(r => r.condition.resourceTypes.includes('main_frame')
          && (!r.condition.regexFilter || new RegExp(r.condition.regexFilter).test(url)))
          .sort((a,b) => b.priority - a.priority)[0];
        if (rule && rule.action.type !== 'allow') {
          fs.writeFileSync(current,'chrome-extension://fixture/refused.html');
          break;
        }
        record.sent.push(url);
      }
      if (process.env.FAKE_COLD_POLICY && url.startsWith('chrome-extension://'))
        fs.appendFileSync(readyLoads,'1');
      fs.writeFileSync(current, process.env.FAKE_READY_DOCUMENT && url.startsWith('chrome-extension://')
        ? process.env.FAKE_READY_DOCUMENT : url);
    }
  }
  if (op === 'get' && arg === 'title' && ext && !process.env.FAKE_UNAVAILABLE) {
    const id = require('node:crypto').createHash('sha256').update(ext).digest('hex')
      .slice(0,32).replace(/./g, digit => 'abcdefghijklmnop'[parseInt(digit,16)]);
    const manifest = JSON.parse(fs.readFileSync(path.join(ext,'manifest.json'),'utf8'));
    const enabled = manifest.declarative_net_request.rule_resources.some(
      rule => rule.id === 'navigation' && rule.enabled === true && rule.path === 'rules.json');
    if (enabled && fs.existsSync(path.join(ext,'ready.html')) && fs.existsSync(current)
        && (!process.env.FAKE_COLD_POLICY || fs.statSync(readyLoads).size > 1)
        && fs.readFileSync(current,'utf8') === 'chrome-extension://' + id + '/ready.html')
      process.stdout.write('Policy ready');
  }
  if (op === 'get' && arg === 'url')
    process.stdout.write(fs.existsSync(current) ? fs.readFileSync(current) : 'about:blank');
  if (op === 'get' && arg === 'text') process.stdout.write(page || (site?.text ?? 'Signed in'));
  if (op === 'get' && arg === 'cdp-url' && !process.env.FAKE_NO_DEVTOOLS)
    process.stdout.write(fs.readFileSync(path.join(bin,'cdp-url'),'utf8')
      .replace('127.0.0.1', process.env.FAKE_DEVTOOLS_HOST || '127.0.0.1'));
  if (op === 'snapshot' || op === 'click') process.stdout.write(page);
  fs.appendFileSync(path.join(bin, 'calls'), JSON.stringify(record)+'\n');
  if (op === 'snapshot' && process.env.FAKE_SNAPSHOT_ERROR) process.exit(1);
  if (op === 'snapshot' && process.env.FAKE_SNAPSHOT_REDIRECT)
    fs.writeFileSync(current,'chrome-extension://fixture/refused.html');
  if (op === 'open' && arg.startsWith('http') && process.env.FAKE_NAVIGATION_ERROR)
    process.exit(1);
  process.exit(0);
}
if (state >= 0) {
  const file = args[state + 2];
  record.directoryMode = (fs.statSync(path.dirname(file)).mode & 0o777).toString(8);
  if (args[state + 1] === 'save') {
    if (process.env.FAKE_PLAINTEXT) fs.writeFileSync(file, '{}', { mode: 0o644 });
    else fs.writeFileSync(file + '.enc', Buffer.from(process.env.FAKE_SEALED || '', 'base64'), { mode: 0o644 });
  } else {
    record.fileMode = (fs.statSync(file).mode & 0o777).toString(8);
    fs.writeFileSync(path.join(bin, 'loaded'), fs.readFileSync(file));
  }
}
fs.appendFileSync(path.join(bin, 'calls'), JSON.stringify(record) + '\n');
if (args.includes('get') && args.includes('url')) {
  const counterFile = path.join(bin, 'url-calls');
  const index = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0;
  fs.writeFileSync(counterFile, String(index + 1));
  const seq = process.env.FAKE_URL_SEQ ? JSON.parse(process.env.FAKE_URL_SEQ) : null;
  const out = seq ? (seq[Math.min(index, seq.length - 1)] || '') : (process.env.FAKE_URL || '');
  process.stdout.write(out + '\n');
}
if (args.includes('get') && args.includes('text')) {
  const counterFile = path.join(bin, 'text-calls');
  const index = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0;
  fs.writeFileSync(counterFile, String(index + 1));
  if (process.env.FAKE_TEXT_FAIL_ON && Number(process.env.FAKE_TEXT_FAIL_ON) === index) {
    process.exit(1);
  }
  process.stdout.write(process.env.FAKE_TEXT || '');
}
const replacePidMarker = path.join(bin, 'replace-pid-file');
if (fs.existsSync(replacePidMarker)) {
  const target = fs.readFileSync(replacePidMarker, 'utf8').trim();
  if (target) fs.writeFileSync(target, '999999');
}
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

/** What Chromium holds: every cookie, and the storage of each frame's origin. */
type FakeSite = {
  cookies?: { name: string; value: string; httpOnly?: boolean }[];
  frames?: {
    origin: string;
    local?: Record<string, string>;
    session?: Record<string, string>;
    /** A sandboxed frame shows its origin but has no storage of its own. */
    sandboxed?: boolean;
  }[];
  /** An embedded page that Chromium lists but refuses to attach to. */
  unreadable?: string;
};

// Chromium's DevTools socket, reduced to the reads the broker makes. Checked
// against Chromium: page storage needs its frame, cookies need no page.
const FAKE_DEVTOOLS = String.raw`
const fs = require('node:fs'), http = require('node:http'), path = require('node:path');
const bin = process.argv[1], file = path.join(bin,'site.json');
const reply = (method, params) => {
  const site = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {};
  const frames = site.frames ?? [];
  if (method === 'Storage.getCookies') return { cookies: site.cookies ?? [] };
  if (method === 'Target.getTargets') return { targetInfos: [
    { targetId:'worker', type:'service_worker', url:'' },
    ...(site.unreadable ? [{ targetId:'gone', type:'iframe', url:site.unreadable }] : []),
    { targetId:'page', type:'page', url:frames[0]?.origin ?? '' }] };
  if (method === 'Target.attachToTarget' && params.targetId === 'page') return { sessionId:'s1' };
  if (method === 'Page.getFrameTree') return { frameTree: {
    frame: { id:'0', securityOrigin: frames[0]?.origin ?? '://' },
    childFrames: frames.slice(1).map((f, i) => ({ frame: { id:String(i + 1), securityOrigin: f.origin } })) } };
  if (method === 'Storage.getStorageKeyForFrame') return frames[params.frameId].sandboxed
    ? { error: 'Frame corresponds to an opaque origin and its storage key cannot be serialized' }
    : { storageKey: frames[params.frameId].origin + '/' };
  if (method === 'DOMStorage.getDOMStorageItems') {
    const { securityOrigin, isLocalStorage } = params.storageId;
    const frame = frames.find(f => f.origin === securityOrigin && !f.sandboxed);
    if (frame) return { entries: Object.entries((isLocalStorage ? frame.local : frame.session) ?? {}) };
  }
};
const send = (socket, value) => {
  const body = Buffer.from(JSON.stringify(value)), head = Buffer.alloc(10);
  head[0] = 0x81;
  if (body.length < 126) head[1] = body.length;
  else if (body.length < 65536) { head[1] = 126; head.writeUInt16BE(body.length,2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(body.length),2); }
  socket.write(Buffer.concat([head.subarray(0, head[1] < 126 ? 2 : head[1] === 126 ? 4 : 10), body]));
};
const server = http.createServer().on('upgrade', (request, socket) => {
  const accept = require('node:crypto').createHash('sha1').update(request.headers['sec-websocket-key']
    + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let data = Buffer.alloc(0);
  socket.on('error', () => {}).on('data', chunk => {
    data = Buffer.concat([data, chunk]);
    while (data.length >= 6) {
      const short = data[1] & 127, start = short === 126 ? 4 : 2;
      const length = short === 126 ? data.readUInt16BE(2) : short;
      if (data.length < start + 4 + length) return;
      const mask = data.subarray(start, start + 4);
      const body = data.subarray(start + 4, start + 4 + length).map((byte, i) => byte ^ mask[i % 4]);
      data = data.subarray(start + 4 + length);
      const { id, method, params } = JSON.parse(Buffer.from(body).toString());
      fs.appendFileSync(path.join(bin,'devtools-calls'), method + '\n');
      // Events share the socket with replies.
      send(socket, { method:'Target.targetInfoChanged', params:{} });
      const result = reply(method, params);
      send(socket, result && !result.error ? { id, result }
        : { id, error: { message: result?.error ?? 'Frame not found' } });
    }
  });
});
server.listen(0,'127.0.0.1',() => {
  fs.writeFileSync(path.join(bin,'cdp-url.tmp'),
    'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fixture\n');
  fs.renameSync(path.join(bin,'cdp-url.tmp'), path.join(bin,'cdp-url'));
});
`;

type Harness = ReturnType<typeof createHarness>;

function createHarness() {
  const root = mkdtempSync("/dev/shm/hackerai-browser-saved-login-");
  rmSync(root, { recursive: true });
  const bin = mkdtempSync("/tmp/hackerai-saved-login-cli-");
  writeFileSync(`${bin}/agent-browser`, `#!${process.execPath}\n${FAKE_CLI}`, {
    mode: 0o700,
  });
  // Strip ambient AGENT_BROWSER_* variables so developer shell settings never
  // leak into exact child-environment assertions.
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("AGENT_BROWSER_"),
    ),
  );
  const env = {
    ...baseEnv,
    PATH: `${bin}:${process.env.PATH}`,
    AGENT_BROWSER_SESSION: "default",
    AGENT_BROWSER_SOCKET_DIR: `${root}/sockets`,
    AGENT_BROWSER_CONFIG: `${root}/config.json`,
  };
  const shell = (command: string, extra: Record<string, string> = {}) =>
    spawnSync(command, {
      shell: true,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 20_000,
    });
  const prepared = shell(
    browserSessionCommand("prepare", root, Date.now() + 60_000, true),
  );
  assert.equal(prepared.status, 0, prepared.stderr);
  // Preparing runs the CLI once through the gate; start from an empty ledger.
  writeFileSync(`${bin}/calls`, "");
  const listeners: ChildProcess[] = [];
  return {
    root,
    bin,
    shell,
    calls: () =>
      existsSync(`${bin}/calls`)
        ? readFileSync(`${bin}/calls`, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    resetCalls: () => writeFileSync(`${bin}/calls`, ""),
    wrapper: (args: string[], extra: Record<string, string> = {}) =>
      spawnSync(
        `${root.replace("/dev/shm/", "/tmp/")}/bin/agent-browser`,
        args,
        {
          env: { ...env, ...extra },
          encoding: "utf8",
          timeout: 5000,
        },
      ),
    /** Chromium's DevTools endpoint, which every page result is checked against. */
    devtools: () => {
      if (existsSync(`${bin}/cdp-url`)) return;
      listeners.push(
        spawn(process.execPath, ["-e", FAKE_DEVTOOLS, bin], {
          stdio: "ignore",
        }),
      );
      for (let i = 0; i < 200 && !existsSync(`${bin}/cdp-url`); i++)
        spawnSync("sleep", ["0.05"]);
      assert.ok(existsSync(`${bin}/cdp-url`), "DevTools did not start");
    },
    site: (site: FakeSite, page: string) => {
      writeFileSync(`${bin}/site.json`, JSON.stringify(site));
      writeFileSync(`${bin}/page-text`, page);
    },
    /** A fake daemon socket that models agent-browser 0.39.3's JSON protocol. */
    liveDaemon: (
      name: string,
      options: {
        sealed?: string;
        plaintext?: boolean;
        relaunched?: boolean;
        error?: string;
      } = {},
    ) => {
      const path = `${root}/sockets/${name}.sock`;
      const logPath = `${bin}/daemon-${name}.jsonl`;
      if (existsSync(path)) rmSync(path);
      if (existsSync(logPath)) rmSync(logPath);
      const serverScript = [
        "import base64, json, os, pathlib, socket, sys",
        "sock_path, log_path, cfg = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])",
        "s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
        "s.bind(sock_path)",
        "s.listen(8)",
        "while True:",
        "    conn, _ = s.accept()",
        "    with conn:",
        "        reader = conn.makefile('rb')",
        "        while True:",
        "            line = reader.readline(65537)",
        "            if not line: break",
        "            cmd = json.loads(line)",
        "            action = cmd.get('action', '')",
        "            target = cmd.get('path', '')",
        "            mode = oct(os.stat(os.path.dirname(target)).st_mode & 0o777)[2:] if target else ''",
        "            with open(log_path, 'a') as f:",
        "                f.write(json.dumps({'cmd': cmd, 'directoryMode': mode}) + '\\n')",
        "            if action == 'close':",
        "                resp = {'id': cmd.get('id'), 'success': True, 'data': {'closed': True}}",
        "                conn.sendall((json.dumps(resp) + '\\n').encode('utf-8'))",
        "                break",
        "            if cfg.get('error'):",
        "                resp = {'id': cmd.get('id'), 'success': False, 'error': cfg['error']}",
        "            else:",
        "                relaunched = bool(cfg.get('relaunched'))",
        "                lifecycle = {",
        "                    'reused': not relaunched,",
        "                    'launched': relaunched,",
        "                    'relaunchedBrowser': False,",
        "                    'restartedBackground': False,",
        "                    'effectiveLaunch': {'browserLaunched': True},",
        "                }",
        "                if cfg.get('plaintext'):",
        "                    pathlib.Path(target).write_text('{}')",
        "                    saved_path = target",
        "                else:",
        "                    pathlib.Path(target + '.enc').write_bytes(base64.b64decode(cfg.get('sealed', '')))",
        "                    saved_path = target + '.enc'",
        "                resp = {'id': cmd.get('id'), 'success': True, 'data': {'saved': True, 'path': saved_path, 'lifecycle': lifecycle}}",
        "            conn.sendall((json.dumps(resp) + '\\n').encode('utf-8'))",
      ].join("\n");
      listeners.push(
        spawn(
          "python3",
          ["-c", serverScript, path, logPath, JSON.stringify(options)],
          { stdio: "ignore" },
        ),
      );
      for (let i = 0; i < 100 && !existsSync(path); i++)
        spawnSync("sleep", ["0.05"]);
      assert.ok(existsSync(path), "daemon listener did not start");
      return {
        requests: () =>
          existsSync(logPath)
            ? readFileSync(logPath, "utf8")
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line))
            : [],
      };
    },
    /** A socket file left behind by a daemon that has exited. */
    openSocket: (name: string) => {
      const made = spawnSync(
        "python3",
        [
          "-c",
          "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])",
          `${root}/sockets/${name}.sock`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(made.status, 0, made.stderr);
    },
    // Array.from builds the array in the test's realm: under Jest, node:fs
    // returns arrays from another realm, which deepEqual tells apart from [].
    transferDirectories: () =>
      Array.from(readdirSync(root)).filter((entry) =>
        entry.startsWith(".saved-login-"),
      ),
    protectedSessions: () =>
      existsSync(`${root}/protected-sessions`)
        ? readFileSync(`${root}/protected-sessions`, "utf8").trim().split("\n")
        : [],
    cleanup: () => {
      for (const listener of listeners) listener.kill();
      shell(browserSessionCommand("cleanup", root, 0));
      rmSync(bin, { recursive: true, force: true });
    },
  };
}

function withHarness(run: (harness: Harness) => void) {
  const harness = createHarness();
  try {
    run(harness);
  } finally {
    harness.cleanup();
  }
}

const SEALED = Buffer.from("synthetic sealed state bytes 5e2a").toString(
  "base64",
);

export function verifySavedLoginExport() {
  withHarness((h) => {
    // No live daemon for the session: nothing runs and nothing is exported.
    const missing = h.shell(savedLoginCommand("save-login", h.root, "admin"));
    assert.equal(missing.status, 3);
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.protectedSessions(), []);

    // A socket left by an exited daemon is not a live browser. The CLI would
    // start a new blank one and export it, so nothing may run.
    h.openSocket("admin");
    const stale = h.shell(savedLoginCommand("save-login", h.root, "admin"), {
      FAKE_SEALED: SEALED,
    });
    assert.equal(stale.status, 3);
    assert.equal(stale.stdout, "");
    assert.deepEqual(h.calls(), []);
    // Nothing was saved, so the session must not stay protected for the run.
    assert.deepEqual(h.protectedSessions(), []);
    rmSync(`${h.root}/sockets/admin.sock`);

    // A daemon with no launched browser reports unavailable (exit 3) without
    // protecting the session or running the CLI.
    h.liveDaemon("empty", { error: "Browser not launched" });
    const unlaunched = h.shell(
      savedLoginCommand("save-login", h.root, "empty"),
    );
    assert.equal(unlaunched.status, 3);
    assert.equal(unlaunched.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.protectedSessions(), []);
    assert.deepEqual(h.transferDirectories(), []);

    // A daemon whose Chrome died auto-launches a blank browser on state_save
    // (lifecycle.launched = true). Treat that as unavailable (exit 3), close
    // the blank browser, do not protect the session, and remove the file.
    const relaunchedDaemon = h.liveDaemon("relaunched", {
      sealed: SEALED,
      relaunched: true,
    });
    const relaunched = h.shell(
      savedLoginCommand("save-login", h.root, "relaunched"),
    );
    assert.equal(relaunched.status, 3);
    assert.equal(relaunched.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(
      relaunchedDaemon.requests().map((entry) => entry.cmd.action),
      ["state_save", "close"],
    );
    assert.deepEqual(h.protectedSessions(), []);
    assert.deepEqual(h.transferDirectories(), []);

    // Live daemon export speaks state_save directly over the Unix socket: the
    // CLI is never invoked, so ensure_daemon() cannot restart a live browser.
    const daemon = h.liveDaemon("admin", { sealed: SEALED });
    const saved = h.shell(savedLoginCommand("save-login", h.root, "admin"));
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(saved.stdout.trim(), SEALED);
    assert.deepEqual(h.calls(), []);
    const [request] = daemon.requests();
    assert.equal(request.cmd.action, "state_save");
    assert.equal(request.directoryMode, "700");
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["admin"]);

    // A daemon without a key writes plaintext: refused (exit 4), removed, and not protected.
    h.liveDaemon("plain", { plaintext: true });
    const plain = h.shell(savedLoginCommand("save-login", h.root, "plain"));
    assert.equal(plain.status, 4);
    assert.equal(plain.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["admin"]);

    // A daemon error fails (exit 5) and still leaves no transfer file behind.
    h.liveDaemon("broken", { error: "CDP disconnected" });
    const failed = h.shell(savedLoginCommand("save-login", h.root, "broken"));
    assert.equal(failed.status, 5);
    assert.equal(failed.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.transferDirectories(), []);
  });
}

export function verifySavedLoginLoad() {
  withHarness((h) => {
    writeFileSync(h.root + "/active-session", "ordinary");
    const loaded = h.shell(
      savedLoginCommand("load-login", h.root, "saved-admin"),
      { HACKERAI_SAVED_LOGIN_STATE: SEALED },
    );
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.equal(readFileSync(`${h.bin}/loaded`).toString("base64"), SEALED);
    const [call] = h.calls();
    assert.deepEqual(call.args.slice(0, 4), [
      "--session",
      "saved-admin",
      "state",
      "load",
    ]);
    assert.match(call.args[4], /\/state\.json\.enc$/);
    assert.equal(call.directoryMode, "700");
    assert.equal(call.fileMode, "600");
    assert.equal(call.hasState, false);
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["saved-admin"]);
    assert.equal(readFileSync(h.root + "/active-session", "utf8"), "ordinary");

    const failed = h.shell(
      savedLoginCommand("load-login", h.root, "saved-other"),
      { HACKERAI_SAVED_LOGIN_STATE: SEALED, FAKE_EXIT: "1" },
    );
    assert.notEqual(failed.status, 0);
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["saved-admin", "saved-other"]);
  });
}

const accountUrl = "https://app.example.test/account";
const allowedOrigins = [
  "https://app.example.test",
  "https://login.example.test",
];
const redirected = "https://app.example.test:8443/other";

function broker(
  h: Harness,
  action: string | ProtectedBrowserAction,
  extra: Record<string, string> = {},
  name = "saved-admin",
) {
  h.devtools();
  const result = h.shell(brokerBrowserCommand(h.root, name), {
    FAKE_NAVIGATION: redirected,
    HACKERAI_BROWSER_BROKER_ACTION: JSON.stringify({
      ...(typeof action === "string"
        ? { action, url: accountUrl, target: "@e1" }
        : action),
      allowedOrigins,
    }),
    ...extra,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

export function verifyBrokerRedirects(action: string) {
  withHarness((h) => {
    const result = broker(h, action);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      action === "open" ? [accountUrl] : [],
    );
    assert.equal(result.blocked, true);
  });
}

export function verifyBrokerGate() {
  withHarness((h) => {
    const target = "https://login.example.test/return";
    const result = broker(h, "open", { FAKE_NAVIGATION: target });
    assert.equal(result.ok, true);
    assert.equal(result.url, target);
    assert.ok(h.calls().length > 0 && h.calls().every((c) => c.locked));
    assert.equal(h.shell(browserSessionCommand("pause", h.root, 0)).status, 0);
    writeFileSync(h.root + "/active-session", "human");
    h.resetCalls();
    assert.equal(broker(h, "get_text").ok, false);
    const loading = h.shell(
      savedLoginCommand("load-login", h.root, "saved-admin"),
      {
        HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(allowedOrigins),
        HACKERAI_SAVED_LOGIN_STATE: SEALED,
        FAKE_NAVIGATION: target,
      },
    );
    assert.notEqual(loading.status, 0);
    assert.deepEqual(h.calls(), []);
    assert.equal(readFileSync(h.root + "/active-session", "utf8"), "human");
  });
}

function verifyResumedBroker() {
  withHarness((h) => {
    const marker = h.root + "/verify-required";
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
    assert.equal(h.shell(browserSessionCommand("pause", h.root, 0)).status, 0);
    assert.equal(h.shell(browserSessionCommand("resume", h.root, 0)).status, 0);
    h.resetCalls();
    assert.equal(broker(h, "click").ok, false);
    assert.equal(broker(h, "get_text").ok, false);
    assert.equal(broker(h, "snapshot", {}, "saved-other").ok, false);
    // The CLI can exit successfully for help without taking a snapshot.
    const help = broker(h, { action: "snapshot", selector: "--help" });
    assert.equal(existsSync(marker), true);
    assert.equal(help.ok, false);
    assert.equal(broker(h, "click").ok, false);
    assert.deepEqual(h.calls(), []);

    const failed = h.shell(brokerBrowserCommand(h.root, "saved-admin"), {
      FAKE_NAVIGATION: accountUrl,
      FAKE_SNAPSHOT_ERROR: "1",
      HACKERAI_BROWSER_BROKER_ACTION: JSON.stringify({
        action: "snapshot",
        allowedOrigins,
      }),
    });
    assert.equal(failed.status, 0);
    assert.deepEqual(JSON.parse(failed.stdout), {
      ok: false,
      error: "Browser command failed (exit 1).",
    });
    assert.ok(h.calls().some((c) => c.args.includes("snapshot")));
    assert.equal(broker(h, "click").ok, false);
    assert.equal(
      broker(h, "snapshot", { FAKE_SNAPSHOT_REDIRECT: "1" }).blocked,
      true,
    );
    assert.equal(existsSync(marker), true);
    assert.equal(broker(h, "click").ok, false);
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
    assert.equal(broker(h, "click").ok, false);
    assert.equal(broker(h, "snapshot").ok, true);
    assert.equal(existsSync(marker), false);
    assert.equal(broker(h, "click").ok, true);
    assert.ok(h.calls().every((c) => c.locked));
  });
}

export function verifyIsolatedCheck() {
  withHarness((h) => {
    const run = (target: string, extra = {}) => {
      const result = h.shell(
        savedLoginCommand("check-login", h.root, "saved-admin", {
          url: accountUrl,
          marker: "Signed in",
        }),
        {
          HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(allowedOrigins),
          FAKE_NAVIGATION: target,
          ...extra,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const result = run(redirected);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [accountUrl],
    );
    assert.equal(result.blocked, true);
    assert.equal(
      h.calls().some((c) => c.args.includes("text")),
      false,
    );
    const failed = { FAKE_NAVIGATION_ERROR: "1" };
    assert.equal(run(redirected, failed).blocked, true);
    assert.deepEqual(run(accountUrl, failed), { url: null, marker: null });
    assert.deepEqual(run(accountUrl), { url: accountUrl, marker: true });
  });
}

export function verifyPolicyUnavailable() {
  withHarness((h) => {
    // A failed startup can leave a nonblank error page in the daemon.
    const unavailable = { FAKE_UNAVAILABLE: "1", FAKE_NAVIGATION: accountUrl };
    assert.equal(broker(h, "open", unavailable).ok, false);
    assert.equal(broker(h, "open", unavailable).ok, false);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [],
    );
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
    rmSync(h.root + "/sockets/saved-admin.sock");
    h.resetCalls();
    assert.equal(broker(h, "open", unavailable).ok, false);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [],
    );
  });
}

export function verifySavedLoginCheck() {
  withHarness((h) => {
    const check = (extra: Record<string, string>, marker?: string) => {
      const result = h.shell(
        savedLoginCommand("check-login", h.root, "saved-admin", {
          url: "https://app.example.test/account",
          marker,
        }),
        extra,
      );
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.deepEqual(
      check(
        {
          FAKE_URL: "https://app.example.test/account?code=synthetic-code",
          FAKE_TEXT: "Signed in as alice",
        },
        "as alice",
      ),
      { url: "https://app.example.test/account", marker: true },
    );
    assert.deepEqual(check({ FAKE_URL: "https://app.example.test/login" }), {
      url: "https://app.example.test/login",
      marker: null,
    });
    assert.deepEqual(check({ FAKE_EXIT: "1" }, "as alice"), {
      url: null,
      marker: null,
    });
    // A navigation between `get url` and `get text body` discards the split pair
    // until both URL reads agree on the same document.
    rmSync(`${h.bin}/url-calls`, { force: true });
    rmSync(`${h.bin}/text-calls`, { force: true });
    assert.deepEqual(
      check(
        {
          FAKE_URL_SEQ: JSON.stringify([
            "https://app.example.test/account",
            "https://app.example.test/login",
            "https://app.example.test/login",
            "https://app.example.test/login",
          ]),
          FAKE_TEXT: "Signed in as alice",
        },
        "as alice",
      ),
      { url: "https://app.example.test/login", marker: true },
    );
    // An error mid-poll after an earlier poll must not reuse a stale marker.
    rmSync(`${h.bin}/url-calls`, { force: true });
    rmSync(`${h.bin}/text-calls`, { force: true });
    assert.deepEqual(
      check(
        {
          FAKE_URL_SEQ: JSON.stringify([
            "https://app.example.test/account",
            "https://app.example.test/account",
            "https://app.example.test/login",
          ]),
          FAKE_TEXT: "Loading...",
          FAKE_TEXT_FAIL_ON: "1",
        },
        "as alice",
      ),
      { url: null, marker: null },
    );
  });
}

// Every way the audit found to read, export, redirect or hand out a protected
// session, plus commands and flags the gate has never heard of. The gate is an
// allowlist, so each must be refused before the CLI runs.
const BYPASSES: string[][] = [
  // Commands that read values, run scripts or record request data.
  ["cookies"],
  ["cookies", "get", "--json"],
  ["storage", "local"],
  ["storage", "session", "get", "token"],
  ["state", "save", "/tmp/x.json"],
  ["state", "show", "x"],
  ["eval", "document.cookie"],
  ["wait", "--fn", "document.cookie"],
  ["wait", "-f", "localStorage.length"],
  ["network", "requests", "--json"],
  ["network", "har", "stop", "/tmp/x"],
  ["network", "route", "**/*", "--body", "x"],
  ["console"],
  ["errors"],
  ["trace", "start", "/tmp/trace.zip"],
  ["profiler", "start"],
  ["inspect"],
  ["get", "cdp-url"],
  ["stream", "enable"],
  ["connect", "9222"],
  ["auth", "save", "x"],
  ["session", "info"],
  ["set", "headers", "{}"],
  ["upload", "@e1", "/etc/passwd"],
  ["download", "@e1", "/tmp/x"],
  ["diff", "snapshot", "--baseline", "/etc/passwd"],
  ["record", "start", "/tmp/x.webm"],
  ["read", "https://x.test"],
  ["batch"],
  ["clipboard", "read"],
  ["plugins", "list"],
  ["mcp"],
  ["dashboard"],
  ["install"],
  ["future-command-not-in-0-39"],
  // Global flags, wherever they appear, including as text or a flag value.
  ["--config", "/tmp/evil.json", "snapshot"],
  ["snapshot", "--config", "/tmp/evil.json"],
  ["--restore", "open", "https://x.test"],
  ["--restore=key", "snapshot"],
  ["--restore-save", "always", "snapshot"],
  ["--session-name", "x", "snapshot"],
  ["--state", "/tmp/s.json", "snapshot"],
  ["--profile", "/tmp/p", "open", "https://x.test"],
  ["--profile=/tmp/p", "open", "https://x.test"],
  ["--cdp", "9222", "snapshot"],
  ["--auto-connect", "snapshot"],
  ["-p", "browserbase", "snapshot"],
  ["--provider", "kernel", "snapshot"],
  ["--proxy", "http://x.test:8080", "snapshot"],
  ["fill", "@e1", "--proxy", "http://x.test:8080"],
  ["type", "@e1", "-p", "foo"],
  ["--args", "--remote-debugging-port=9333", "snapshot"],
  ["--extension", "/tmp/ext", "snapshot"],
  ["--init-script", "/tmp/s.js", "snapshot"],
  ["--executable-path", "/tmp/chrome", "snapshot"],
  ["--allow-file-access", "snapshot"],
  ["--headers", "{}", "open", "https://x.test"],
  ["--namespace", "other", "snapshot"],
  ["--debug", "snapshot"],
  ["--idle-timeout", "1", "snapshot"],
  ["wait", "--text", "--proxy"],
  ["snapshot", "-d", "--cdp"],
  ["snapshot", "--made-up-flag"],
  ["click", "@e1", "-h"],
  ["close", "--all"],
  ["wait", "-d", "/tmp/download"],
  // Page images, which text masking cannot cover.
  ["screenshot"],
  ["screenshot", "--full", "/tmp/page.png"],
  ["pdf", "/tmp/page.pdf"],
  // Subcommands and pages outside the allowlist.
  ["get", "cookies"],
  ["is", "secret"],
  ["mouse", "record"],
  ["open"],
  ["open", "file:///root/.agent-browser/sessions/"],
  ["open", "data:text/html,x"],
  ["open", "javascript:alert(document.cookie)"],
  ["goto", "view-source:https://x.test"],
  ["navigate", "chrome://version"],
  ["tab", "new", "file:///etc/passwd"],
];

// Ordinary page work still runs in the protected session.
const PAGE_COMMANDS: string[][] = [
  ["snapshot", "-i"],
  ["snapshot", "-i", "-c", "-d", "3", "-s", "#main"],
  ["--json", "snapshot", "--interactive"],
  ["open", "https://app.example.test/account"],
  ["open", "localhost:3000/login"],
  ["open", "about:blank"],
  ["click", "@e2", "--new-tab"],
  ["fill", "@e3", "alice@example.test"],
  ["type", "@e3", "hello", "--delay", "20"],
  ["press", "Enter"],
  ["get", "text", "body"],
  ["get", "attr", "@e1", "href"],
  ["is", "visible", "@e1"],
  ["wait", "--text", "Signed in"],
  ["wait", "--load", "networkidle"],
  ["find", "role", "button", "click", "--name", "Submit"],
  ["tab", "new", "https://app.example.test/"],
  ["scroll", "down", "500"],
  ["back"],
  ["close"],
];

// Variables the CLI or its daemon would read. None may reach a protected
// session's CLI; the gate pins its own routing instead.
const HOSTILE_ENV: Record<string, string> = {
  AGENT_BROWSER_CONFIG: "/tmp/evil.json",
  AGENT_BROWSER_RESTORE_SAVE: "always",
  AGENT_BROWSER_RESTORE: "key",
  AGENT_BROWSER_SESSION_NAME: "x",
  AGENT_BROWSER_STATE: "/tmp/state.json",
  AGENT_BROWSER_PROFILE: "/tmp/p",
  AGENT_BROWSER_PROXY: "http://x.test:8080",
  AGENT_BROWSER_ARGS: "--remote-debugging-port=9333",
  AGENT_BROWSER_INIT_SCRIPTS: "/tmp/s.js",
  AGENT_BROWSER_EXTENSIONS: "/tmp/ext",
  AGENT_BROWSER_PLUGINS: '[{"command":"/tmp/p"}]',
  AGENT_BROWSER_CDP: "9222",
  AGENT_BROWSER_AUTO_CONNECT: "1",
  AGENT_BROWSER_PROVIDER: "kernel",
  AGENT_BROWSER_NAMESPACE: "other",
  AGENT_BROWSER_ALLOW_FILE_ACCESS: "1",
  AGENT_BROWSER_EXECUTABLE_PATH: "/tmp/chrome",
  AGENT_BROWSER_A_FUTURE_VARIABLE: "x",
  HTTPS_PROXY: "http://x.test:8080",
  http_proxy: "http://x.test:8080",
  ALL_PROXY: "http://x.test:8080",
};

// Navigation targets. agent-browser 0.39.3 passes http(s):, about:, data:,
// file: and chrome: URLs to Chrome as they are and prefixes anything else
// with https://, so a protected session may only open a web page, about:blank
// or a bare host. Each refused target is tried with every navigating command.
const REFUSED_URLS: string[] = [
  "data:text/html,x",
  "data:1,<script>x</script>",
  "DATA:text/html,x",
  "file:///etc/passwd",
  "file:0/etc/passwd",
  "FILE:///etc/passwd",
  "javascript:alert(1)",
  "javascript:1;alert(1)",
  "JavaScript:1",
  "blob:https://app.example.test/1",
  "view-source:https://app.example.test",
  "chrome://version",
  "chrome-extension://abc/page.html",
  "about:1",
  "about:srcdoc",
  "about:blank#x",
  "http:foo",
  "https:foo",
  "HTTP:foo",
  "https:/app.example.test",
  "http://",
  "https:///etc/passwd",
  "ftp://app.example.test",
  "ws://app.example.test",
  // Whitespace and control characters, which Chrome may strip.
  " data:text/html,x",
  "\tfile:///etc/passwd",
  "java\tscript:alert(1)",
  "https://app.example.test\n",
  " https://app.example.test",
  "https://app.example.test/\u00a0",
  "\u0001javascript:alert(1)",
  // Bare hosts with a port that is not a whole decimal 1..65535.
  "localhost:0",
  "localhost:65536",
  "localhost:99999",
  "localhost:+1",
  "localhost:1e3",
  "localhost:80a",
  "localhost:",
  "localhost:\u0663",
  "localhost:8080:1",
  "[::1]:0",
  "[::1]:x",
  "[::1]:",
  "[::1",
  "[javascript:1]",
  // Bare forms that are not a host name.
  "foo:1",
  "user@app.example.test",
  "app_example.test",
];

const ALLOWED_URLS: string[] = [
  "https://app.example.test/account?tab=1#top",
  "http://localhost:3000/login",
  "HTTPS://APP.EXAMPLE.TEST/",
  "about:blank",
  "app.example.test",
  "app.example.test:65535/path?q=1#x",
  "localhost",
  "localhost:1",
  "127.0.0.1:8080",
  "[::1]",
  "[::1]:8080",
  "[::1]:8080/login",
];

export function verifyProtectedSessionUrls() {
  withHarness((h) => {
    assert.equal(
      h.shell(savedLoginCommand("load-login", h.root, "saved-admin"), {
        HACKERAI_SAVED_LOGIN_STATE: SEALED,
      }).status,
      0,
    );
    const call = (args: string[]) =>
      h.wrapper(["--session", "saved-admin", ...args]);
    for (const url of REFUSED_URLS) {
      for (const args of [
        ["open", url],
        ["goto", url],
        ["navigate", url],
        ["tab", "new", url],
      ]) {
        h.resetCalls();
        assert.equal(call(args).status, 75, JSON.stringify(args));
        assert.deepEqual(h.calls(), [], JSON.stringify(args));
      }
    }
    for (const url of ALLOWED_URLS) {
      for (const args of [
        ["open", url],
        ["tab", "new", url],
      ]) {
        h.resetCalls();
        const result = call(args);
        assert.equal(
          result.status,
          0,
          `${JSON.stringify(args)} ${result.stderr}`,
        );
        assert.deepEqual(h.calls()[0]?.args, [
          "--session",
          "saved-admin",
          ...args,
        ]);
      }
    }
  });
}

export function verifyProtectedSessionRefusals() {
  withHarness((h) => {
    assert.equal(
      h.shell(savedLoginCommand("load-login", h.root, "saved-admin"), {
        HACKERAI_SAVED_LOGIN_STATE: SEALED,
      }).status,
      0,
    );
    const protectedCall = (
      args: string[],
      extra: Record<string, string> = {},
    ) => h.wrapper(["--session", "saved-admin", ...args], extra);
    for (const args of BYPASSES) {
      h.resetCalls();
      const result = protectedCall(args);
      assert.equal(result.status, 75, JSON.stringify(args));
      assert.match(result.stderr, /holds a saved login/);
      assert.match(result.stderr, /use snapshot or get text/);
      assert.deepEqual(h.calls(), [], JSON.stringify(args));
    }
    // The session can also be chosen by variable or inline.
    for (const [args, extra] of [
      [["cookies"], { AGENT_BROWSER_SESSION: "saved-admin" }],
      [["--session=saved-admin", "storage", "local"], {}],
    ] as Array<[string[], Record<string, string>]>) {
      h.resetCalls();
      assert.equal(h.wrapper(args, extra).status, 75, JSON.stringify(args));
      assert.deepEqual(h.calls(), []);
    }
    for (const args of PAGE_COMMANDS) {
      h.resetCalls();
      const result = protectedCall(args);
      assert.equal(
        result.status,
        0,
        `${JSON.stringify(args)} ${result.stderr}`,
      );
      assert.deepEqual(h.calls()[0]?.args, [
        "--session",
        "saved-admin",
        ...args,
      ]);
    }
    // A hostile environment changes nothing: the command runs with only the
    // gate's own routing.
    h.resetCalls();
    assert.equal(protectedCall(["snapshot", "-i"], HOSTILE_ENV).status, 0);
    assert.deepEqual(h.calls()[0].env, {
      AGENT_BROWSER_SOCKET_DIR: `${h.root}/sockets`,
      AGENT_BROWSER_CONFIG: `${h.root}/config.json`,
      AGENT_BROWSER_RESTORE_SAVE: "never",
    });
    // Safe non-routing daemon fingerprint boolean AGENT_BROWSER_NO_AUTO_DIALOG
    // is normalized with agent-browser 0.39.3's truthy/falsy rules (including
    // "yes"/"no") so post-handoff snapshot -i does not restart the daemon;
    // and if a daemon PID changes during verify-required, verification refuses to clear.
    for (const [raw, expected] of [
      ["false", "0"],
      ["no", "0"],
      ["0", "0"],
      ["", "0"],
      ["true", "1"],
      ["1", "1"],
      ["YES", "1"],
      ["yes", "1"],
    ]) {
      h.resetCalls();
      assert.equal(
        protectedCall(["snapshot", "-i"], {
          AGENT_BROWSER_NO_AUTO_DIALOG: raw,
        }).status,
        0,
      );
      assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, expected);
    }
    // Explicitly seed the "yes" baseline before resume, independently of the
    // normalization matrix order above, and assert child_env on both
    // verify-required invocations.
    h.resetCalls();
    assert.equal(
      protectedCall(["snapshot", "-i"], {
        AGENT_BROWSER_NO_AUTO_DIALOG: "yes",
      }).status,
      0,
    );
    assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, "1");
    h.liveDaemon("saved-admin", { sealed: SEALED });
    const pidFile = `${h.root}/sockets/saved-admin.pid`;
    writeFileSync(pidFile, "111111");
    assert.equal(
      h.shell(browserSessionCommand("resume", h.root, Date.now() + 60_000))
        .status,
      0,
    );
    assert.equal(existsSync(`${h.root}/verify-required`), true);
    h.resetCalls();
    writeFileSync(`${h.bin}/replace-pid-file`, pidFile);
    const restarted = protectedCall(["snapshot", "-i"], {
      AGENT_BROWSER_NO_AUTO_DIALOG: "yes",
    });
    assert.equal(restarted.status, 75);
    assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, "1");
    assert.equal(existsSync(`${h.root}/verify-required`), true);
    rmSync(`${h.bin}/replace-pid-file`, { force: true });
    // Once the daemon stays intact, snapshot -i clears verify-required and
    // still forwards the normalized child_env value.
    h.resetCalls();
    assert.equal(
      protectedCall(["snapshot", "-i"], {
        AGENT_BROWSER_NO_AUTO_DIALOG: "yes",
      }).status,
      0,
    );
    assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, "1");
    assert.equal(existsSync(`${h.root}/verify-required`), false);
    // A rewritten config would replace every default, so it is refused.
    writeFileSync(`${h.root}/config.json`, '{"proxy":"http://x.test:8080"}');
    h.resetCalls();
    assert.equal(protectedCall(["snapshot", "-i"]).status, 75);
    assert.deepEqual(h.calls(), []);
    writeFileSync(`${h.root}/config.json`, "{}");
    // Another session is not gated and keeps its environment.
    h.resetCalls();
    assert.equal(
      h.wrapper(["--session", "other", "cookies"], {
        AGENT_BROWSER_PROXY: "http://x.test:8080",
      }).status,
      0,
    );
    assert.equal(h.calls()[0].env.AGENT_BROWSER_PROXY, "http://x.test:8080");
  });
}

if (typeof it !== "undefined") {
  const linux = process.platform === "linux" ? it : it.skip;
  linux("prepares and expires without Python 3.10 orig_argv", async () => {
    const dir = mkdtempSync("/tmp/browser-compat-");
    const root = mkdtempSync("/dev/shm/hackerai-browser-compat-");
    rmSync(root, { recursive: true });
    try {
      writeFileSync(
        dir + "/sitecustomize.py",
        "import sys\nif hasattr(sys,'orig_argv'): del sys.orig_argv\n",
      );
      const result = spawnSync(
        browserSessionCommand("prepare", root, Date.now() + 1000, false),
        {
          shell: true,
          encoding: "utf8",
          env: { ...process.env, PYTHONPATH: dir },
        },
      );
      expect(result.status).toBe(0);
      expect(existsSync(root)).toBe(true);
      for (let i = 0; i < 60 && existsSync(root); i++)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  linux(
    "returns only origin and path for broker URL fields and get_url",
    () => {
      withHarness((h) => {
        const destination = accountUrl + "?ticket=private#section";
        const opened = broker(h, "open", { FAKE_NAVIGATION: destination });
        expect(opened.url).toBe(accountUrl);
        expect(broker(h, "get_url")).toMatchObject({
          url: accountUrl,
          output: accountUrl,
        });
        expect(
          JSON.stringify(broker(h, { action: "open", url: redirected })),
        ).not.toContain("private");
      });
    },
  );
  linux.each(["back", "open", "close"] as const)(
    "recovers a blocked takeover with %s under the policy lock",
    (recovery) => {
      withHarness((h) => {
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        expect(h.shell(browserSessionCommand("pause", h.root, 0)).status).toBe(
          0,
        );
        const ext = readdirSync(h.root).find((file) =>
          /^navigation-[a-f0-9]{64}$/.test(file),
        );
        expect(ext).toBeDefined();
        // The simulated viewer follows an undeclared redirect while paused.
        expect(
          h.shell("agent-browser --session saved-admin open " + accountUrl, {
            AGENT_BROWSER_EXTENSIONS: h.root + "/" + ext,
            FAKE_NAVIGATION: redirected,
          }).status,
        ).toBe(0);
        expect(h.calls().flatMap((c) => c.sent ?? [])).not.toContain(
          redirected,
        );
        expect(h.shell(browserSessionCommand("resume", h.root, 0)).status).toBe(
          0,
        );
        h.resetCalls();
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          false,
        );
        expect(broker(h, "snapshot")).toMatchObject({
          ok: false,
          blocked: true,
        });
        expect(broker(h, "click").ok).toBe(false);
        expect(broker(h, { action: "open", url: redirected }).ok).toBe(false);
        expect(broker(h, recovery, { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        if (recovery !== "close") {
          expect(broker(h, "click").ok).toBe(false);
          expect(broker(h, "back").ok).toBe(false);
          expect(broker(h, "snapshot").ok).toBe(true);
          expect(broker(h, "click").ok).toBe(true);
        }
        expect(existsSync(h.root + "/verify-required")).toBe(false);
        expect(
          broker(h, "open", { FAKE_NAVIGATION: accountUrl }, "saved-other").ok,
        ).toBe(true);
        expect(h.calls().every((c) => c.locked)).toBe(true);
        expect(h.calls().flatMap((c) => c.sent ?? [])).not.toContain(
          redirected,
        );
      });
    },
  );
  it("keeps 48 KiB of headroom under Linux's 128 KiB single argument limit", () => {
    const maxArgumentBytes = 128 * 1024;
    const requiredHeadroom = 48 * 1024;
    for (const gate of [false, true]) {
      const command = browserSessionCommand(
        "prepare",
        "/dev/shm/hackerai-browser-" + "a".repeat(24),
        1_900_000_000_999,
        gate,
      );
      expect(Buffer.byteLength(command) + 1).toBeLessThanOrEqual(
        maxArgumentBytes - requiredHeadroom,
      );
      expect(command.match(/def write_cli_at_prepare_receipt/g)).toHaveLength(
        1,
      );
    }
  });

  linux(
    "a failed extension write leaves no partial policy and a retry succeeds",
    () => {
      withHarness((h) => {
        writeFileSync(
          h.bin + "/sitecustomize.py",
          [
            "from pathlib import Path",
            "write = Path.write_text",
            "def interrupted(self, *args, **kwargs):",
            "    if self.name == 'ready.js': raise OSError('interrupted')",
            "    return write(self, *args, **kwargs)",
            "Path.write_text = interrupted",
          ].join("\n"),
        );
        expect(broker(h, "open", { PYTHONPATH: h.bin }).ok).toBe(false);
        expect(
          readdirSync(h.root).filter((p) => p.includes("navigation-")),
        ).toEqual([]);
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
      });
    },
  );
  linux(
    "passes literal dash-prefixed form values through one stdin command",
    () => {
      withHarness((h) => {
        for (const [action, value] of [
          ["fill", "--help"],
          ["type", "-123"],
          ["select", "-option"],
        ] as const) {
          h.resetCalls();
          expect(
            broker(
              h,
              { action, target: "@e1", value },
              { FAKE_NAVIGATION: accountUrl },
            ).ok,
          ).toBe(true);
          const call = h.calls().find((c) => c.batch);
          expect(call.batch).toEqual([[action, "@e1", value]]);
          expect(call.args).not.toContain(value);
        }
      });
    },
  );
  linux("reports a useful CLI reason without forwarding raw stderr", () => {
    withHarness((h) => {
      for (const reason of ["Element not found", "Unknown ref"]) {
        const result = broker(h, "click", {
          FAKE_ACTION_ERROR: reason + ": private-fixture",
          FAKE_NAVIGATION: accountUrl,
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/element not found.*new snapshot/i);
        expect(JSON.stringify(result)).not.toContain("private-fixture");
      }
    });
  });
  linux(
    "isolated login checks block redirects before reading the destination",
    verifyIsolatedCheck,
  );
  linux(
    "broker actions hold the handoff lock through the final check",
    verifyBrokerGate,
  );
  linux(
    "resumed broker requires a successful snapshot of the same session",
    verifyResumedBroker,
  );
  describe("a saved login the site stops accepting during the run", () => {
    const app = "https://app.example.test";
    const login = app + "/login";
    const dashboard = app + "/dashboard";
    type Site = {
      redirects?: Record<string, string>;
      passwords?: string[];
      cookies?: string[];
      statuses?: Record<string, number>;
      text?: string;
      unreadable?: boolean;
    };
    const saved = { url: accountUrl, marker: "", cookies: ["sid"] };
    const signedIn: Site = { cookies: ["sid"] };
    const scenario = (
      run: (tools: {
        h: Harness;
        site: (site: Site) => void;
        act: (action: object, login?: object | null) => any;
        load: () => any;
        rechecks: () => number;
      }) => void,
    ) =>
      withHarness((h) => {
        const site = (value: Site) =>
          writeFileSync(h.bin + "/expiry-site.json", JSON.stringify(value));
        site(signedIn);
        run({
          h,
          site,
          act: (action, watched = saved) =>
            broker(h, {
              ...action,
              ...(watched && { login: watched }),
            } as ProtectedBrowserAction),
          /** The check the worker runs right after it loads the login. */
          load: () =>
            JSON.parse(
              h.shell(
                savedLoginCommand("check-login", h.root, "saved-admin", saved),
                {
                  HACKERAI_BROWSER_ALLOWED_ORIGINS:
                    JSON.stringify(allowedOrigins),
                  FAKE_NAVIGATION: accountUrl,
                },
              ).stdout,
            ),
          rechecks: () =>
            h.calls().filter((c) => c.args.slice(2).join(" ") === "tab new")
              .length,
        });
      });

    linux.each(["reload", "open", "snapshot"])(
      "asks the check page again when %s lands on the sign-in page",
      (action) =>
        scenario(({ h, site, act }) => {
          expect(
            act({ action: "open", url: dashboard }).signIn,
          ).toBeUndefined();
          site({ redirects: { [accountUrl]: login, [dashboard]: login } });
          // The page can also redirect by itself while the Agent is idle.
          if (action === "snapshot")
            writeFileSync(h.bin + "/current-url", login);
          const result = act({ action, url: dashboard });
          expect(result.signIn.check).toEqual({ url: login, marker: null });
          // The check ran elsewhere: the Agent's page is still in front.
          expect(readFileSync(h.bin + "/current-url", "utf8")).toBe(login);
          expect(existsSync(h.bin + "/other-tab-url")).toBe(false);
          expect(h.calls().every((c) => c.locked)).toBe(true);
        }),
    );
    linux("notices a sign-in form shown in place and a lost marker", () =>
      scenario(({ site, act }) => {
        const marked = { ...saved, marker: "Signed in" };
        expect(act({ action: "open", url: dashboard }, marked).ok).toBe(true);
        site({ cookies: ["sid"], passwords: [dashboard], text: "Welcome" });
        expect(act({ action: "reload" }, marked).signIn.check).toEqual({
          url: accountUrl,
          marker: false,
        });
      }),
    );
    linux("notices a redirect to a sign-in service outside the site", () =>
      scenario(({ site, act }) => {
        act({ action: "open", url: dashboard });
        const service = "https://id.example.net/authorize";
        site({ redirects: { [accountUrl]: service, [dashboard]: service } });
        const result = act({ action: "reload" });
        expect(result).toMatchObject({ ok: false, blocked: true });
        expect(result.signIn.check.blocked).toBe(true);
      }),
    );
    linux("opens the last good page again when the check page is public", () =>
      scenario(({ site, act }) => {
        act({ action: "open", url: dashboard + "?tab=1" });
        site({ redirects: { [dashboard + "?tab=1"]: login } });
        const { signIn } = act({ action: "reload" });
        expect(signIn.check).toEqual({ url: accountUrl, marker: null });
        expect(signIn.previous).toBe(true);
      }),
    );
    linux("notices that the site removed the sign-in cookies", () =>
      scenario(({ site, act, rechecks }) => {
        // Never seen in the browser: nothing was removed.
        site({ cookies: ["theme"] });
        expect(act({ action: "open", url: dashboard }).signIn).toBeUndefined();
        site(signedIn);
        expect(act({ action: "get_text" }).signIn).toBeUndefined();
        site({ cookies: ["theme"] });
        expect(act({ action: "get_text" }).signIn.cookiesGone).toBe(true);
        expect(rechecks()).toBe(1);
      }),
    );
    linux("returns a snapshot whose refs still work after the recheck", () =>
      scenario(({ h, site, act }) => {
        act({ action: "open", url: dashboard });
        site({ cookies: ["sid"], passwords: [dashboard] });
        const result = act({ action: "snapshot" });
        expect(result.ok).toBe(true);
        expect(Object.keys(result.signIn)).not.toContain("output");
        // The CLI forgets every ref when it opens or switches tabs.
        const ops = h.calls().map((c) => c.args[2]);
        expect(ops.lastIndexOf("snapshot")).toBeGreaterThan(
          ops.lastIndexOf("tab"),
        );
      }),
    );
    linux("notices cookies that are already gone at the first action", () =>
      scenario(({ site, act, load, rechecks }) => {
        expect(load()).toEqual({ url: accountUrl, marker: null });
        site({ cookies: ["theme"] });
        const { signIn } = act({ action: "open", url: dashboard });
        expect(signIn.check).toEqual({ url: accountUrl, marker: null });
        expect(signIn.cookiesGone).toBe(true);
        expect(rechecks()).toBe(1);
      }),
    );
    linux("ignores cookies the browser never listed, even after loading", () =>
      scenario(({ site, act, load, rechecks }) => {
        site({ cookies: ["theme"] });
        expect(load()).toEqual({ url: accountUrl, marker: null });
        for (const action of ["open", "get_text", "reload"])
          expect(act({ action, url: dashboard }).signIn).toBeUndefined();
        expect(rechecks()).toBe(0);
      }),
    );
    linux("answers once when the browser dies during an action", () =>
      scenario(({ h, act }) => {
        act({ action: "open", url: dashboard });
        h.resetCalls();
        const result = broker(
          h,
          {
            action: "hover",
            target: "@e1",
            login: saved,
          } as ProtectedBrowserAction,
          { FAKE_CRASH: "1" },
        );
        expect(result).toEqual({
          ok: false,
          error: "Browser command failed (exit 1).",
        });
        expect(h.calls().length).toBeLessThan(10);
      }),
    );
    linux("still warns about a sign-in page when it cannot be rechecked", () =>
      scenario(({ site, act, rechecks }) => {
        site({ redirects: { [dashboard]: login }, unreadable: true });
        const result = act({ action: "open", url: dashboard });
        expect(result.url).toBe(login);
        expect(result.signIn.check).toEqual({ url: null, marker: null });
        expect(rechecks()).toBe(0);
      }),
    );
    linux("does not take a refused page for a sign-out", () =>
      scenario(({ site, act, rechecks }) => {
        act({ action: "open", url: dashboard });
        site({
          cookies: ["sid"],
          redirects: { [app + "/users"]: app + "/unauthorized" },
          text: "403 Forbidden",
        });
        for (const path of ["/admin", "/users"]) {
          const result = act({ action: "open", url: app + path });
          expect(result.ok).toBe(true);
          expect(result.signIn).toBeUndefined();
          expect(act({ action: "get_text" }).output).toBe("403 Forbidden");
        }
        expect(rechecks()).toBe(0);
      }),
    );
    linux(
      "reports a login that still works when one page asks to sign in",
      () =>
        scenario(({ site, act, rechecks }) => {
          act({ action: "open", url: dashboard });
          // Some apps send a user without permission to the sign-in page.
          site({ cookies: ["sid"], redirects: { [app + "/admin"]: login } });
          const { signIn } = act({ action: "open", url: app + "/admin" });
          expect(signIn).toEqual({
            check: { url: accountUrl, marker: null },
            previous: false,
            cookiesGone: false,
          });
          expect(act({ action: "snapshot" }).signIn).toBeUndefined();
          expect(rechecks()).toBe(1);
        }),
    );
    linux("leaves a sign-in session on its sign-in page alone", () =>
      scenario(({ h, site, act }) => {
        site({ passwords: [login] });
        for (const action of ["open", "snapshot", "get_text", "reload"]) {
          const result = act({ action, url: login }, null);
          expect(result.ok).toBe(true);
          expect(result.signIn).toBeUndefined();
        }
        const used = h.calls().map((c) => c.args[2]);
        expect(used).not.toContain("tab");
        expect(used).not.toContain("cookies");
      }),
    );
    linux("closing the login releases a takeover nobody can verify", () =>
      scenario(({ h, act }) => {
        act({ action: "open", url: dashboard });
        h.shell(browserSessionCommand("pause", h.root, 0));
        h.shell(browserSessionCommand("resume", h.root, 0));
        const close = (name: string) =>
          h.shell(savedLoginCommand("close-login", h.root, name)).status;
        expect(close("saved-other")).toBe(0);
        expect(existsSync(h.root + "/verify-required")).toBe(true);
        expect(close("saved-admin")).toBe(0);
        expect(existsSync(h.root + "/verify-required")).toBe(false);
      }),
    );
    linux(
      "reports check-page HTTP 429, 503 and 403 statuses without marking cookies gone or re-opening previous",
      () =>
        scenario(({ site, act, load }) => {
          const marked = { ...saved, marker: "Signed in as Alice" };
          for (const statusCode of [429, 503, 403]) {
            site({
              cookies: ["sid"],
              statuses: { [accountUrl]: statusCode },
              text: "Temporarily blocked",
            });
            expect(load()).toEqual({
              url: accountUrl,
              marker: null,
              status: statusCode,
            });
            site({
              cookies: [],
              passwords: [dashboard],
              statuses: { [accountUrl]: statusCode },
              text: "Temporarily blocked",
            });
            const { signIn } = act({ action: "open", url: dashboard }, marked);
            expect(signIn).toEqual({
              check: { url: accountUrl, marker: false, status: statusCode },
              previous: false,
              cookiesGone: false,
            });
          }
        }),
    );
  });
  describe("values a site changes during the run", () => {
    const COOKIE = "synthetic-rotated-cookie-4d7e";
    const NESTED = "synthetic-rotated-nested-83bc";
    const TAB = "synthetic-rotated-tab-19fa";
    const FRAME = "synthetic-rotated-frame-c05d";
    const site: FakeSite = {
      cookies: [{ name: "refresh", value: COOKIE, httpOnly: true }],
      frames: [
        {
          origin: "https://app.example.test",
          local: { auth: JSON.stringify({ user: { token: NESTED } }) },
          session: { tab_token: TAB },
        },
        { origin: "https://login.example.test", local: { idp_session: FRAME } },
        { origin: "https://ads.example.test", local: { ad: "third-party-ad" } },
      ],
    };
    const page = `cookie ${COOKIE} nested ${NESTED} tab ${TAB} frame ${FRAME}`;
    const masked = (result: { output: string; state: unknown }) => {
      const redactor = new SavedLoginRedactor();
      redactor.add(browserStateValues(result.state));
      return redactor.redact(result.output);
    };
    const hidden = page.replace(
      /synthetic-[\w-]+/g,
      () => SAVED_LOGIN_REDACTION,
    );

    linux.each(["click", "snapshot", "get_text"])(
      "come back with the %s that made the site change them",
      (action) => {
        withHarness((h) => {
          expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
            true,
          );
          const result = broker(h, action, {
            FAKE_ROTATE_ON: action === "get_text" ? "get" : action,
            FAKE_SITE: JSON.stringify(site),
            FAKE_PAGE: page,
          });
          expect(result.output).toBe(page);
          expect(masked(result)).toBe(hidden);
          // Another site's storage stays in the browser.
          expect(JSON.stringify(result)).not.toContain("third-party-ad");
        });
      },
    );
    linux.each(["open", "reload"])("come back with an %s", (action) => {
      withHarness((h) => {
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        const result = broker(h, action, {
          FAKE_NAVIGATION: accountUrl,
          FAKE_ROTATE_ON: action,
          FAKE_SITE: JSON.stringify(site),
          FAKE_PAGE: page,
        });
        expect(browserStateValues(result.state)).toEqual(
          expect.arrayContaining([COOKIE, NESTED, TAB, FRAME]),
        );
      });
    });
    linux("come back with the first snapshot after a takeover", () => {
      withHarness((h) => {
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        h.shell(browserSessionCommand("pause", h.root, 0));
        h.site(site, page);
        h.shell(browserSessionCommand("resume", h.root, 0));
        const snapshot = broker(h, "snapshot");
        expect(snapshot.output).toBe(page);
        expect(masked(snapshot)).toBe(hidden);
        expect(masked(broker(h, "get_text"))).toBe(hidden);
      });
    });
    linux("are hidden on a page that embeds a sandboxed frame", () => {
      withHarness((h) => {
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        const sandboxed = { origin: "https://login.example.test" };
        h.site(
          {
            ...site,
            frames: [site.frames![0], { ...sandboxed, sandboxed: true }],
          },
          COOKIE + " " + NESTED,
        );
        const read = broker(h, "get_text");
        expect(read.ok).toBe(true);
        expect(masked(read)).toBe(
          SAVED_LOGIN_REDACTION + " " + SAVED_LOGIN_REDACTION,
        );
      });
    });
    linux("survive an unreadable frame only when it is another site's", () => {
      withHarness((h) => {
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        h.site({ ...site, unreadable: "https://ads.example.test/ad" }, page);
        // Some browsers announce their endpoint by name.
        const read = broker(h, "get_text", { FAKE_DEVTOOLS_HOST: "localhost" });
        expect(masked(read)).toBe(hidden);
        h.site({ ...site, unreadable: "https://login.example.test/" }, page);
        expect(broker(h, "get_text")).toEqual({
          ok: false,
          error: expect.stringMatching(/could not be checked/),
        });
      });
    });
    linux("hide the page when the browser cannot be read", () => {
      withHarness((h) => {
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        h.site(site, page);
        h.shell(browserSessionCommand("pause", h.root, 0));
        h.shell(browserSessionCommand("resume", h.root, 0));
        const refused = {
          ok: false,
          error: expect.stringMatching(/could not be checked/),
        };
        expect(broker(h, "snapshot", { FAKE_NO_DEVTOOLS: "1" })).toEqual(
          refused,
        );
        // The takeover is not verified by a snapshot nobody could see.
        expect(existsSync(h.root + "/verify-required")).toBe(true);
        h.site(
          {
            frames: [
              {
                origin: "https://app.example.test",
                local: { big: "x".repeat(5 * 1024 * 1024) },
              },
            ],
          },
          page,
        );
        expect(broker(h, "snapshot")).toEqual(refused);
        h.site(site, page);
        expect(broker(h, "snapshot").ok).toBe(true);
      });
    });
  });
  linux("broker refuses page images before running the CLI", () => {
    withHarness((h) => {
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
      h.resetCalls();
      const result = broker(h, "screenshot", { FAKE_NAVIGATION: accountUrl });
      expect(result).toEqual({
        ok: false,
        error: expect.stringMatching(/use snapshot or get_text/i),
      });
      expect(h.calls()).toEqual([]);
    });
  });
  linux("broker rejects option-shaped arguments before dispatch", () => {
    withHarness((h) => {
      const actions: ProtectedBrowserAction[] = [
        { action: "click", target: "-h" },
        { action: "type", target: "@e1", value: "--delay" },
        { action: "press", key: "--version" },
        { action: "wait", text: "--help" },
      ];
      for (const action of actions) {
        assert.equal(broker(h, action).ok, false, action.action);
      }
      assert.deepEqual(h.calls(), []);
      const valid = broker(h, {
        action: "snapshot",
        selector: "#account-menu",
        compact: true,
      });
      assert.equal(valid.ok, true);
      assert.ok(h.calls().some((c) => c.args.includes("#account-menu")));
    });
  });
  linux("a replacement daemon cannot verify the resumed session", () => {
    withHarness((h) => {
      assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
      assert.equal(
        h.shell(browserSessionCommand("pause", h.root, 0)).status,
        0,
      );
      assert.equal(
        h.shell(browserSessionCommand("resume", h.root, 0)).status,
        0,
      );
      rmSync(h.root + "/sockets/saved-admin.sock");
      assert.equal(broker(h, "snapshot").ok, false);
      assert.equal(existsSync(h.root + "/verify-required"), true);
    });
  });
  linux(
    "cold-start policy opens the extension document before querying get url",
    () => {
      withHarness((h) => {
        assert.equal(
          broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok,
          true,
        );
        const calls = h.calls();
        assert.equal(calls[0]?.args[2], "open");
        assert.match(
          calls[0]?.args[3] ?? "",
          /^chrome-extension:\/\/.+\/ready\.html$/,
        );
      });
    },
  );
  linux(
    "a cold policy retries the local document before any site request",
    () => {
      withHarness((h) => {
        assert.equal(
          broker(h, "open", {
            FAKE_NAVIGATION: accountUrl,
            FAKE_COLD_POLICY: "1",
          }).ok,
          true,
        );
        const calls = h.calls();
        const firstRequest = calls.findIndex((call) => call.sent?.length);
        assert.ok(firstRequest > 0);
        assert.equal(
          calls
            .slice(0, firstRequest)
            .filter(
              (call) => call.args[2] === "get" && call.args[3] === "title",
            ).length,
          2,
        );
      });
    },
  );
  linux("policy readiness requires the expected extension document", () => {
    withHarness((h) => {
      const result = broker(h, "open", {
        FAKE_NAVIGATION: accountUrl,
        FAKE_READY_DOCUMENT: "chrome-extension://other/ready.html",
      });
      assert.equal(result.ok, false);
      assert.deepEqual(
        h.calls().flatMap((c) => c.sent ?? []),
        [],
      );
    });
  });
  linux("policy readiness requires an enabled navigation ruleset", () => {
    withHarness((h) => {
      assert.equal(broker(h, "open", { FAKE_UNAVAILABLE: "1" }).ok, false);
      const ext = readdirSync(h.root).find((file) =>
        file.startsWith("navigation-"),
      );
      assert.ok(ext);
      const path = h.root + "/" + ext + "/manifest.json";
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.declarative_net_request.rule_resources[0].enabled = false;
      writeFileSync(path, JSON.stringify(manifest));
      assert.equal(
        broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok,
        false,
      );
      assert.deepEqual(
        h.calls().flatMap((c) => c.sent ?? []),
        [],
      );
    });
  });
  linux(
    "an unavailable origin policy prevents opening the page",
    verifyPolicyUnavailable,
  );
  for (const action of ["open", "dblclick"]) {
    linux(
      "a protected " + action + " prevents cross-port navigation before commit",
      () => verifyBrokerRedirects(action),
    );
  }
  linux("save-login exports only the daemon's sealed file and removes it", () =>
    verifySavedLoginExport(),
  );
  linux("load-login writes a private file only for the load call", () =>
    verifySavedLoginLoad(),
  );
  linux("check-login reports the landing page without its query", () =>
    verifySavedLoginCheck(),
  );
  linux("a protected session refuses commands that expose its values", () =>
    verifyProtectedSessionRefusals(),
  );
  linux("a protected session opens only web pages and about:blank", () =>
    verifyProtectedSessionUrls(),
  );
}
