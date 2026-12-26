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
} from "../../browser-session-program";
import type { ProtectedBrowserAction } from "../../browser-sessions";

/** The program needs /dev/shm and flock, so its tests run only on Linux. */
export const linux = process.platform === "linux" ? it : it.skip;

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
  const lock = spawnSync('flock',['-n','-x',path.join(root,'gate.lock'),'true']);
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
export type FakeSite = {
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

export type Harness = ReturnType<typeof createHarness>;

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

export function withHarness(run: (harness: Harness) => void) {
  const harness = createHarness();
  try {
    run(harness);
  } finally {
    harness.cleanup();
  }
}

export const SEALED = Buffer.from("synthetic sealed state bytes 5e2a").toString(
  "base64",
);

export const accountUrl = "https://app.example.test/account";
export const allowedOrigins = [
  "https://app.example.test",
  "https://login.example.test",
];
export const redirected = "https://app.example.test:8443/other";

export function broker(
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

// A site that can stop accepting the saved login while the Agent uses it.
export const app = "https://app.example.test";
export const login = app + "/login";
export const dashboard = app + "/dashboard";
type ExpirySite = {
  redirects?: Record<string, string>;
  passwords?: string[];
  cookies?: string[];
  statuses?: Record<string, number>;
  text?: string;
  unreadable?: boolean;
};
export const saved = { url: accountUrl, marker: "", cookies: ["sid"] };
export const signedIn: ExpirySite = { cookies: ["sid"] };
export const scenario = (
  run: (tools: {
    h: Harness;
    site: (site: ExpirySite) => void;
    act: (action: object, login?: object | null) => any;
    load: () => any;
    rechecks: () => number;
  }) => void,
) =>
  withHarness((h) => {
    const site = (value: ExpirySite) =>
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
              HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(allowedOrigins),
              FAKE_NAVIGATION: accountUrl,
            },
          ).stdout,
        ),
      rechecks: () =>
        h.calls().filter((c) => c.args.slice(2).join(" ") === "tab new").length,
    });
  });
