/**
 * Printed (with a newline) only by an explicit cleanup after its own successful
 * root removal; never by expiry or an already-absent root. Not a deletion time.
 */
export const BROWSER_SESSION_ROOT_REMOVED = "hackerai-browser-root-removed-v1";

/** A page result nobody may read, because its secrets could not be listed. */
export const BROWSER_STATE_UNCHECKED =
  "The result was withheld because the cookies and storage of the site could not be checked. The action may have run. Take a new snapshot, or close the session.";

// Runs inside the cloud sandbox. No authentication data or encryption keys are
// embedded in this program, its arguments, or its output.
export const BROWSER_SESSION_PROGRAM = String.raw`
import fcntl, json, os, pathlib, shutil, socket, stat, subprocess, sys, time

action, directory = sys.argv[1:3]
root = pathlib.Path(directory)
if root.parent != pathlib.Path('/dev/shm') or not root.name.startswith('hackerai-browser-'):
    raise RuntimeError('Invalid browser session directory')
shim_root = pathlib.Path('/tmp') / root.name

def validate():
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise RuntimeError('Invalid browser session owner')

def write_cli_at_prepare_receipt(value):
    """Persist only the finite optional-check tuple; diagnostics cannot block prepare."""
    temporary = None
    created = False
    try:
        temporary = root / ('.cli-at-prepare-' + os.urandom(12).hex())
        fd = os.open(str(temporary), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        created = True
        with os.fdopen(fd, 'w') as output:
            json.dump(value, output, separators=(',', ':'))
        os.replace(temporary, root / 'cli-at-prepare.json')
    except Exception:
        pass
    finally:
        if created:
            try: temporary.unlink()
            except OSError: pass

def ambient_idle_timeout():
    # Observe only this nonsensitive declaration, not daemon flags or effective state.
    raw = os.environ.get('AGENT_BROWSER_IDLE_TIMEOUT_MS')
    if raw is None: return 'unset'
    if len(raw) > 128: return 'unparsed'
    value = raw.strip()
    if value.startswith('+'): value = value[1:]
    if not value or any(c < '0' or c > '9' for c in value): return 'unparsed'
    timeout = int(value)
    if timeout > 18446744073709551615: return 'unparsed'
    return 'disabled' if timeout == 0 else 'lt_15m' if timeout < 900000 else '15m' if timeout == 900000 else 'gt_15m'

def report_root_removed():
    """Optional constant receipt: this explicit cleanup removed the root itself.
    Unbuffered, so an output failure cannot change the exit status or exception."""
    try:
        os.write(1, b'${BROWSER_SESSION_ROOT_REMOVED}\n')
    except Exception:
        pass

def cleanup(report=False):
    try:
        if root.exists():
            try:
                validate()
            except FileNotFoundError:
                return
            env = dict(os.environ, AGENT_BROWSER_SOCKET_DIR=str(root / 'sockets'),
                       AGENT_BROWSER_CONFIG=str(root / 'config.json'))
            for name in ('AGENT_BROWSER_SESSION_NAME', 'AGENT_BROWSER_PROFILE', 'AGENT_BROWSER_STATE'):
                env.pop(name, None)
            try:
                subprocess.run(['agent-browser', 'close', '--all'], env=env,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=15, check=True)
            finally:
                # Erase checkpoints even if Chrome or its daemon is unresponsive.
                try:
                    shutil.rmtree(root)
                except FileNotFoundError:
                    pass  # Completion and the expiry watchdog can race.
                else:
                    if report:
                        report_root_removed()
    finally:
        if shim_root.exists():
            info = shim_root.lstat()
            if stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid():
                shutil.rmtree(shim_root)

def session_name(value):
    if not value or len(value) > 80 or any(c in value for c in '/\x00\r\n'):
        raise RuntimeError('Invalid browser session name')
    return value

def real_cli():
    """The real CLI, never this root's gate wrapper: worker commands bypass the pause."""
    for entry in os.environ.get('PATH', '').split(os.pathsep):
        candidate = pathlib.Path(entry or '.') / 'agent-browser'
        if shim_root in candidate.parents:
            continue
        if candidate.is_file() and os.access(str(candidate), os.X_OK):
            return str(candidate)
    raise RuntimeError('agent-browser unavailable')

# The saved login this action watches, and the time limit of a running recheck.
watched_login = None
recheck_until = None

def cli(name, *args, timeout=30, capture=False):
    if recheck_until is not None:
        timeout = min(timeout, max(1, recheck_until - time.monotonic()))
    env = dict(os.environ, AGENT_BROWSER_SOCKET_DIR=str(root / 'sockets'),
               AGENT_BROWSER_CONFIG=str(root / 'config.json'), AGENT_BROWSER_RESTORE_SAVE='never')
    for key in ('AGENT_BROWSER_SESSION', 'AGENT_BROWSER_SESSION_NAME', 'AGENT_BROWSER_PROFILE',
                'AGENT_BROWSER_STATE', 'AGENT_BROWSER_RESTORE', 'AGENT_BROWSER_NAMESPACE',
                'AGENT_BROWSER_CDP', 'AGENT_BROWSER_AUTO_CONNECT', 'AGENT_BROWSER_PROVIDER',
                'HACKERAI_SAVED_LOGIN_STATE', 'HACKERAI_BROWSER_BROKER_ACTION',
                'HACKERAI_BROWSER_ALLOWED_ORIGINS'):
        env.pop(key, None)
    # Form values beginning with '-' are literal data. Batch reads a single
    # typed command from stdin, outside the CLI's global flag parser.
    literal = action == 'broker-action' and args[0] in ('fill','type','select') and args[2].startswith('-')
    command = ['batch','--bail'] if literal else args
    data = json.dumps([args]).encode() if literal else None
    try:
        return subprocess.run([real_cli(), '--session', name, *command], env=env,
                              stdin=None if literal else subprocess.DEVNULL, input=data,
                              stderr=subprocess.PIPE if action == 'broker-action' else subprocess.DEVNULL,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              timeout=timeout, check=True)
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
        if action != 'broker-action' or recheck_until is not None:
            raise
        # Never return the command, selector, page text or raw stderr.
        reason = (error.stderr or b'')[:4096].lower()
        if isinstance(error, subprocess.TimeoutExpired) or b'timeout' in reason or b'timed out' in reason:
            message = 'Browser action timed out.'
        elif b'not found' in reason or b'no element' in reason or b'unknown ref' in reason:
            message = 'Element not found. Take a new snapshot.'
        elif b'strict mode' in reason or b'multiple elements' in reason:
            message = 'Multiple elements matched. Use a more specific target.'
        elif b'not visible' in reason or b'not interactable' in reason or b'disabled' in reason:
            message = 'The target is not currently interactive.'
        elif b'net::err_' in reason:
            message = 'Page request failed. Check connectivity and the site address.'
        else:
            message = 'Browser command failed (exit %d).' % error.returncode
        answer({'ok':False,'error':message})
        sys.exit(0)

def protect(name):
    """Mark a session as holding a saved login; the gate wrapper reads this."""
    path = root / 'protected-sessions'
    names = set(path.read_text().split('\n')) if path.exists() else set()
    names.discard('')
    names.add(name)
    temporary = root / ('.protected-sessions-' + os.urandom(12).hex())
    fd = os.open(str(temporary), os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as output:
        output.write('\n'.join(sorted(names)) + '\n')
    os.replace(str(temporary), str(path))

def set_active_session(name):
    temporary = root / ('.active-session-' + os.urandom(12).hex())
    fd = os.open(str(temporary), os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w') as output:
            output.write(name)
        os.replace(str(temporary), str(root / 'active-session'))
    except BaseException:
        try: os.unlink(str(temporary))
        except OSError: pass
        raise

def origin_of(raw_url):
    if not isinstance(raw_url, str) or not raw_url or any(ord(c) < 33 or ord(c) == 127 or c.isspace() for c in raw_url):
        return None
    parts = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit(raw_url)
    scheme = parts.scheme.lower()
    if scheme not in ('http', 'https') or not parts.hostname or parts.username or parts.password:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    host = parts.hostname.lower()
    if ':' in host and not host.startswith('['):
        host = '[' + host + ']'
    default_port = 80 if scheme == 'http' else 443
    return f'{scheme}://{host}' if port is None or port == default_port else f'{scheme}://{host}:{port}'
def page_location(url):
    origin = origin_of(url)
    if not origin:
        return 'about:blank'
    path = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit(url).path
    return origin + (path or '/')

def hold_gate():
    # One action per process. Keep the descriptor open through the last URL
    # check, so a pause cannot transfer control while the broker is running.
    fd = os.open(str(root / 'gate.lock'), os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    if (root / 'paused').exists():
        if action != 'broker-action':
            sys.exit(75)
        print(json.dumps({'ok': False, 'error': 'Browser control is paused.'}))
        sys.exit(0)
    # A protected load or login check must not replace the human's page
    # while the broker is waiting for its first snapshot.
    if action != 'broker-action' and (root / 'verify-required').exists():
        sys.exit(75)
    return fd

def current_url(name):
    return cli(name, 'get', 'url', capture=True, timeout=15).stdout.decode('utf-8', 'replace').strip()

class NavigationBlocked(Exception):
    pass

def page_status(name):
    """Best-effort HTTP response status of the current document via Navigation Timing."""
    try:
        raw = cli(
            name,
            'eval',
            "(() => { const n = performance.getEntriesByType('navigation')[0]; return n && Number.isInteger(n.responseStatus) && n.responseStatus > 0 ? n.responseStatus : null; })()",
            capture=True,
            timeout=10,
        ).stdout.decode('utf-8', 'replace').strip()
        if not raw or raw == 'null':
            return None
        if raw.startswith('{'):
            parsed = json.loads(raw)
            val = parsed.get('data', {}).get('result', parsed.get('result'))
        else:
            val = int(raw.strip('"'))
        return val if isinstance(val, int) and not isinstance(val, bool) and 100 <= val <= 599 else None
    except Exception:
        return None

def ambiguous_http_status(status):
    return status in (403, 429) or (isinstance(status, int) and 500 <= status <= 599)

def check_page(name, url, marker, allowed):
    """Open the check page and report where it landed (origin and path, never
    the query), whether the identity marker appeared, and its HTTP status."""
    parse = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit
    landed, found, status = None, None, None
    def require_allowed(value):
        if allowed is not None and origin_of(value) not in allowed:
            raise NavigationBlocked()
    try:
        require_allowed(url)
        try:
            cli(name, 'open', url)
        except subprocess.CalledProcessError:
            if allowed is not None:
                # Offline Chrome error pages indicate a transport failure.
                # A refusal document still indicates a blocked navigation.
                failed_url = current_url(name)
                if origin_of(failed_url) or failed_url.startswith('chrome-extension://'):
                    require_allowed(failed_url)
            raise
        deadline = time.monotonic() + 5
        while True:
            before = current_url(name)
            require_allowed(before)
            parts = parse(before)
            candidate_url = parts.scheme + '://' + parts.netloc + parts.path
            if not marker:
                candidate_status = page_status(name)
                after = current_url(name)
                require_allowed(after)
                after_parts = parse(after)
                if after_parts.scheme + '://' + after_parts.netloc + after_parts.path != candidate_url:
                    landed, status = None, None
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(0.5)
                    continue
                landed = candidate_url
                status = candidate_status
                break
            text = cli(name, 'get', 'text', 'body', capture=True, timeout=10).stdout.decode('utf-8', 'replace')
            candidate_status = page_status(name)
            after = current_url(name)
            require_allowed(after)
            after_parts = parse(after)
            after_url = after_parts.scheme + '://' + after_parts.netloc + after_parts.path
            if after_url != candidate_url:
                # Document navigated between reads; discard the split pair.
                landed, found, status = None, None, None
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.5)
                continue
            landed = candidate_url
            found = marker in text
            status = candidate_status
            if found or ambiguous_http_status(status) or time.monotonic() >= deadline:
                break
            time.sleep(1)
    except NavigationBlocked:
        return {'blocked': True, 'url': None, 'marker': False}
    except Exception:
        # Never pair an updated URL with a stale marker from an earlier poll.
        landed, found, status = None, None, None
    out = {'url': landed, 'marker': found}
    if status is not None:
        out['status'] = status
    return out

def sign_in_page(url):
    """Whether the address reads like a sign-in or signed-out page. A hint only."""
    import re
    parts = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit(url)
    pattern = (r'[/_-](log|sign)(ed|ged)?[-_]?(in|on|out)([/._-]|$)'
               r'|/(o?auth2?|sso|authorize|sessions?/new|session-expired)/?$')
    # Single-page apps can keep their route after the hash.
    return any(re.search(pattern, part, re.I) for part in (parts.path, parts.fragment.split('?')[0]))

def login_memory(name):
    """What the broker remembers about a watched login. last_good can hold a
    query, so the file stays in this private directory."""
    return root / ('login-watch-' + __import__('hashlib').sha256(name.encode()).hexdigest())

def lists_sign_in_cookie(name, url, names):
    """Whether the browser lists any of these cookies for the current page, or
    None when it cannot tell: it lists only the ones that reach that page."""
    if not names or origin_of(current_url(name)) != origin_of(url):
        return None
    try:
        listed = json.loads(cli(name, 'cookies', 'get', '--json', capture=True, timeout=10).stdout)
        return any(cookie['name'] in names for cookie in listed['data']['cookies'])
    except Exception:
        return None  # An unreadable list proves nothing.

def take_snapshot(name):
    argv = ['snapshot']
    if spec.get('interactive', True): argv.append('-i')
    if spec.get('compact'): argv.append('-c')
    if spec.get('full'): argv.append('--full')
    if isinstance(spec.get('depth'), int): argv.extend(['-d', str(spec['depth'])])
    if isinstance(spec.get('selector'), str) and spec['selector']: argv.extend(['-s', spec['selector']])
    return cli(name, *argv, capture=True, timeout=30).stdout.decode('utf-8', 'replace')

class PageLost(Exception):
    def __init__(self, sign_in=None):
        super().__init__()
        self.sign_in = sign_in

def write_login_memory(memory, state):
    try:
        tmp = memory.with_name(memory.name + '.tmp.' + str(os.getpid()))
        tmp.write_text(json.dumps(state))
        os.replace(str(tmp), str(memory))
    except OSError:
        pass

def recheck_login(name, url):
    """Did the site stop accepting this saved login? The page alone never
    decides: a hint only opens the login's check page in a separate tab, so the
    Agent's page survives. Returns None without a hint, else what was seen."""
    global recheck_until
    recheck_until = time.monotonic() + 60
    try:
        url = url or current_url(name)
        allowed = spec['allowedOrigins']
        memory = login_memory(name)
        try:
            seen = json.loads(memory.read_text()) if memory.exists() else None
        except (OSError, ValueError):
            seen = None
        if not isinstance(seen, dict):
            seen = {'cookies': False, 'last_good': None, 'cleared': None, 'cleared_at': 0}
        def off_site(value):
            return origin_of(value) not in allowed and bool(origin_of(value) or value.startswith('chrome-extension://'))
        def cookies_gone():
            # Gone only if the browser listed one before, at the load check or since.
            listed = lists_sign_in_cookie(name, watched_login['url'], watched_login['cookies'])
            if listed:
                seen['cookies'] = True
            return listed is False and seen['cookies']
        gone = cookies_gone()
        form = False
        try:
            if not off_site(url):
                fields = cli(name, 'get', 'count', 'input[type=password]', capture=True, timeout=10).stdout
                form = int(fields) > 0
        except Exception:
            pass  # The address and the cookies can still give a hint.
        hint = [page_location(url), gone, form]
        result = None
        cleared_fresh = (
            hint == seen.get('cleared')
            and (time.time() - seen.get('cleared_at', 0)) < 30
        )
        if not (off_site(url) or sign_in_page(url) or gone or form):
            seen.update(last_good=url, cleared=None, cleared_at=0)
        elif not cleared_fresh or op in ('open', 'reload', 'back', 'forward'):
            result = {'check': {'url': None, 'marker': None}, 'previous': False, 'cookiesGone': False}
            tab = None
            try:
                import re
                tabs = cli(name, 'tab', 'list', capture=True, timeout=10).stdout.decode('utf-8', 'replace')
                current = re.search(r'^\s*\u2192\s*\[(t\d+)\]', tabs, re.M).group(1)
                cli(name, 'tab', 'new', timeout=10)
                tab = current
                result['check'] = check_page(name, watched_login['url'], watched_login.get('marker'), allowed)
                if result['check']['url'] and not ambiguous_http_status(result['check'].get('status')):
                    seen['cleared'] = hint
                    seen['cleared_at'] = time.time()
                    result['cookiesGone'] = cookies_gone()
                    if result['check']['marker'] is None and seen['last_good']:
                        # Without a marker a public check page proves nothing. A page
                        # this login opened before and that now asks to sign in does.
                        cli(name, 'open', seen['last_good'], timeout=30)
                        landed = current_url(name)
                        result['previous'] = off_site(landed) or sign_in_page(landed)
            except Exception:
                pass  # Keep what was established; a failed read proves nothing.
            finally:
                if tab:
                    recheck_until = time.monotonic() + 20
                    try:
                        cli(name, 'tab', 'close', timeout=10)
                        cli(name, 'tab', tab, timeout=10)
                        if op == 'snapshot' and not off_site(url):
                            # Tab commands drop every element ref, so the
                            # snapshot taken before them is of no use.
                            result['output'] = take_snapshot(name)
                            if page_location(current_url(name)) != page_location(url):
                                raise PageLost(result)
                    except PageLost:
                        raise
                    except Exception:
                        raise PageLost(result)
        write_login_memory(memory, seen)
        return result
    finally:
        recheck_until = None

def read_browser_state(name, origins):
    for attempt in range(3):
        try:
            return browser_state(name, origins)
        except Exception:
            # A frame can navigate between two reads.
            time.sleep(0.2)
    return None

def answer(result, url=None):
    """Print the broker's one result, with the recheck of a watched login."""
    verify = root / 'verify-required'
    # After a takeover, wait until a snapshot has verified the page.
    if watched_login and not (verify.exists() and verify.read_text() != 'blocked'):
        try:
            sign_in = recheck_login(session_name(sys.argv[3]), url)
            if sign_in:
                output = sign_in.pop('output', None)
                if output is not None and result['ok']:
                    result['output'] = output
                    refreshed = read_browser_state(session_name(sys.argv[3]), spec['allowedOrigins'])
                    if refreshed is None:
                        result = {'ok': False, 'error': '${BROWSER_STATE_UNCHECKED}'}
                    else:
                        result['state'] = refreshed
                result['signIn'] = sign_in
        except PageLost as lost:
            result = {'ok': False, 'error': 'The page was lost while checking the sign-in. Open it again and take a fresh snapshot.'}
            if isinstance(lost.sign_in, dict):
                lost.sign_in.pop('output', None)
                result['signIn'] = lost.sign_in
        except Exception:
            pass
    print(json.dumps(result))

def browser_state(name, origins):
    """Every cookie of the browser, HttpOnly included, and the localStorage and
    sessionStorage of the allowed origins on its pages, in the shape of a saved
    state. The daemon's own export opens a tab to read each embedded site, which
    hides the page and closes its menus, so ask Chromium directly instead.
    Returns the whole state each time: a list of what was already sent would
    lose a value for good whenever the worker misses one reply."""
    url = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit(
        cli(name, 'get', 'cdp-url', capture=True, timeout=10).stdout.decode().strip())
    if url.scheme != 'ws' or url.hostname not in ('127.0.0.1', 'localhost'):
        raise RuntimeError('Unexpected browser endpoint')
    budget, deadline, last = [4194304], time.monotonic() + 10, [0]
    with socket.create_connection(('127.0.0.1', url.port), timeout=5) as connection, connection.makefile('rb') as reader:
        def read(size):
            budget[0] -= size
            if budget[0] < 0 or time.monotonic() > deadline:
                raise RuntimeError('Browser state is too large')
            data = reader.read(size)
            if len(data) != size:
                raise RuntimeError('Browser connection closed')
            return data
        def call(method, params={}, session=None):
            last[0] += 1
            message = {'id': last[0], 'method': method, 'params': params}
            if session: message['sessionId'] = session
            body = json.dumps(message).encode()
            # Clients must mask their frames; an all-zero mask changes no byte.
            connection.sendall(b'\x81\xfe' + len(body).to_bytes(2, 'big') + bytes(4) + body)
            while True:
                data, final = b'', False
                while not final:
                    head = read(2)
                    size = head[1] & 127
                    if size > 125: size = int.from_bytes(read(2 if size == 126 else 8), 'big')
                    final = bool(head[0] & 128)
                    data += read(size)
                    if head[0] & 15 > 2: data, final = b'{}', True
                reply = json.loads(data)
                if reply.get('id') == last[0]:
                    if 'error' in reply: raise LookupError(reply['error'].get('message'))
                    return reply['result']
        connection.sendall(('GET %s HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            'Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n' % (url.path, url.port,
            __import__('base64').b64encode(os.urandom(16)).decode())).encode())
        if b' 101 ' not in reader.readline(1024):
            raise RuntimeError('Browser connection refused')
        while reader.readline(4096).strip(): pass
        storage = []
        for target in call('Target.getTargets')['targetInfos']:
            if target['type'] not in ('page', 'iframe'): continue
            try:
                session = call('Target.attachToTarget', {'targetId': target['targetId'], 'flatten': True})['sessionId']
                pending, found = [call('Page.getFrameTree', session=session)['frameTree']], set()
            except LookupError:
                # An advert that is gone or unreadable must not hide the page.
                if origin_of(target['url']) in origins: raise
                continue
            while pending:
                tree = pending.pop()
                pending += tree.get('childFrames', [])
                if tree['frame']['securityOrigin'] not in origins: continue
                try:
                    call('Storage.getStorageKeyForFrame', {'frameId': tree['frame']['id']}, session)
                except LookupError as error:
                    # A sandboxed frame shows its site's origin but has no storage.
                    if 'opaque origin' in str(error): continue
                found.add(tree['frame']['securityOrigin'])
            for origin in sorted(found):
                entry = {'origin': origin}
                for key, local in (('localStorage', True), ('sessionStorage', False)):
                    entry[key] = [{'name': k, 'value': v} for k, v in call('DOMStorage.getDOMStorageItems',
                        {'storageId': {'securityOrigin': origin, 'isLocalStorage': local}}, session)['entries']]
                storage.append(entry)
        return {'cookies': call('Storage.getCookies')['cookies'], 'origins': storage}

def daemon_generation(name):
    sock = (root / 'sockets' / (name + '.sock')).lstat()
    return f'{sock.st_dev}:{sock.st_ino}:{sock.st_ctime_ns}'

def navigation_policy(name, origins, resumed_daemon=None):
    # The CLI's domain filter cannot distinguish schemes or ports. Install
    # Chromium document rules before the first navigation. They also cover
    # redirect hops, page-initiated navigations and the time between calls.
    import hashlib, re
    if not isinstance(origins, list) or not origins or any(not o or origin_of(o) != o for o in origins):
        raise RuntimeError('Invalid protected origins')
    allowed = sorted(set(origins))
    digest = hashlib.sha256(json.dumps(allowed).encode()).hexdigest()
    ext = root / ('navigation-' + digest)
    if not ext.exists():
        manifest = {
            'manifest_version': 3, 'name': 'Navigation policy', 'version': '1',
            'permissions': ['declarativeNetRequest'], 'host_permissions': ['<all_urls>'],
            'declarative_net_request': {'rule_resources': [
                {'id': 'navigation', 'enabled': True, 'path': 'rules.json'}]},
            'web_accessible_resources': [
                {'resources': ['refused.html'], 'matches': ['<all_urls>']}],
        }
        documents = {'resourceTypes': ['main_frame']}
        rules = [{
            'id': 1, 'priority': 1, 'condition': documents,
            'action': {'type': 'redirect', 'redirect': {'extensionPath': '/refused.html'}},
        }]
        for i, origin in enumerate(allowed):
            rules.append({'id': i + 2, 'priority': 2, 'action': {'type': 'allow'},
                          'condition': dict(documents, regexFilter='^' + re.escape(origin) + '/')})
        # gate.lock serializes writers. Publish the entire policy in one rename.
        stage = pathlib.Path(__import__('tempfile').mkdtemp(prefix='.navigation-',dir=root))
        try:
            (stage / 'rules.json').write_text(json.dumps(rules))
            (stage / 'refused.html').write_text('<title>Navigation blocked</title>')
            (stage / 'ready.html').write_text('<script src="ready.js"></script>')
            (stage / 'ready.js').write_text(
                "chrome.declarativeNetRequest.getEnabledRulesets().then(ids => {"
                "if (ids.includes('navigation')) document.title = 'Policy ready'; });")
            (stage / 'manifest.json').write_text(json.dumps(manifest))
            stage.rename(ext)
        finally:
            shutil.rmtree(stage,ignore_errors=True)
    os.environ['AGENT_BROWSER_EXTENSIONS'] = str(ext)
    # The pinned CLI otherwise forces headed mode for extensions.
    os.environ['AGENT_BROWSER_ARGS'] = os.environ.get('AGENT_BROWSER_ARGS', '') + ',--headless=new'
    os.environ['AGENT_BROWSER_NO_XVFB'] = '1'
    # A failed startup may leave a nonblank error page. Only reuse a verified
    # policy in the same live daemon, even when reusing the same session name.
    def generation():
        return f'{digest}:{daemon_generation(name)}'
    ready = root / ('navigation-active-' + hashlib.sha256(name.encode()).hexdigest())
    if resumed_daemon is not None:
        # Never bootstrap a new browser or navigate away from the resumed page.
        if ready.read_text() != f'{digest}:{resumed_daemon}':
            raise RuntimeError('Browser session changed during handoff')
        return allowed
    def policy_ready():
        if not ready.exists():
            return False
        try:
            if ready.read_text() != generation():
                return False
        except OSError:
            return False
        return current_url(name) != 'about:blank'
    if not policy_ready():
        ready.unlink(missing_ok=True)
        # Chromium derives the ID of an unpacked extension from its path.
        digits = hashlib.sha256(str(ext).encode()).hexdigest()[:32]
        extension_id = ''.join(chr(97 + int(d, 16)) for d in digits)
        document = 'chrome-extension://' + extension_id + '/ready.html'
        # On cold start Chromium can open the URL before registering the
        # extension or finishing async ruleset activation. Retry only its local
        # document, never a site request, and fail closed if it never settles.
        last_error = 'Navigation policy unavailable'
        for attempt in range(3):
            if attempt:
                time.sleep(0.2)
            cli(name, 'open', document, timeout=45)
            if current_url(name) != document:
                last_error = 'Unexpected policy document'
                continue
            if cli(name, 'get', 'title', capture=True, timeout=15).stdout.strip() == b'Policy ready':
                break
            last_error = 'Navigation policy unavailable'
        else:
            raise RuntimeError(last_error)
        cli(name, 'open', 'about:blank', timeout=15)
        ready.write_text(generation())
    return allowed

def transfer_directory():
    """A fresh private directory for one state file; the caller removes it in finally.
    The daemon writes 0644 files, so only this 0700 directory keeps them private
    (the Agent runs as the same user, so the file must also be short-lived)."""
    os.umask(0o077)
    directory = root / ('.saved-login-' + os.urandom(12).hex())
    directory.mkdir(mode=0o700)
    return directory

if action == 'prepare':
    os.umask(0o077)
    root.mkdir(mode=0o700)
    (root / 'sockets').mkdir(mode=0o700)
    (root / 'state').mkdir(mode=0o700)
    (root / 'config.json').write_text('{}')
    write_cli_at_prepare_receipt([1, 2])  # Version1, not checked; never a daemon version.
    if sys.argv[-1] == 'gate':
        real = shutil.which('agent-browser')
        if not real:
            raise RuntimeError('agent-browser unavailable')
        shim_root.mkdir(mode=0o700)
        gate_bin = shim_root / 'bin'
        gate_bin.mkdir(mode=0o700)
        # The wrapper holds the same flock for the entire CLI lifetime. The
        # server can only create the paused marker after the current command
        # exits; subsequent CLI invocations wait until explicit resume.
        wrapper = '''#!/usr/bin/env python3
import fcntl, hashlib, json, os, pathlib, sys, time
root = pathlib.Path(%r)
fd = os.open(str(root / 'gate.lock'), os.O_CREAT | os.O_RDWR, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
while (root / 'paused').exists():
    fcntl.flock(fd, fcntl.LOCK_UN)
    time.sleep(0.2)
    fcntl.flock(fd, fcntl.LOCK_EX)
active = root / 'active-session'
verify = root / 'verify-required'
name = os.environ.get('AGENT_BROWSER_SESSION', 'default')
if name == 'default' and active.exists():
    name = active.read_text().strip()
args = []
skip_next = False
for arg in sys.argv[1:]:
    if skip_next:
        name = arg
        skip_next = False
    elif arg == '--session':
        skip_next = True
    elif arg.startswith('--session='):
        name = arg.split('=', 1)[1]
    else:
        args.append(arg)
if skip_next or not name or len(name) > 80 or any(c in name for c in '/\\x00\\r\\n'):
    raise RuntimeError('Invalid browser session name')
protected = root / 'protected-sessions'
child_env = None  # None: the real CLI inherits this environment unchanged.
if protected.exists() and name in protected.read_text().split('\\n'):
    # A saved login lives in this session. Fail closed over the whole CLI:
    # only the page commands below run, with only their own listed flags, in
    # an environment and config this gate builds. The CLI reads its global
    # flags anywhere in argv, even inside text, so no other dash token is
    # passed through. Anything not listed (a future command, flag or variable
    # included) is refused or dropped.
    def refuse():
        print('This browser session holds a saved login, so this command was not executed. Only page commands run in it: open, snapshot, click, fill, type, press, get text and similar, with their basic flags. Page images are refused because a saved value cannot be masked in them: use snapshot or get text. Commands and options that read cookies, storage or saved state, run scripts, record network data, or change or attach the browser are refused.', file=sys.stderr)
        sys.exit(75)
    def before_path(value):
        for stop in '/?#':
            value = value.split(stop, 1)[0]
        return value
    def page_url(value):
        # The whole token is an http(s) URL, about:blank, or a bare host with
        # an optional port. The CLI passes http(s):, about:, data:, file: and
        # chrome: URLs on as they are and puts https:// before anything else,
        # so a bare host must not read as a scheme: it is a dotted name,
        # localhost, an IPv4 address or a bracketed IPv6 address, and its
        # port is a whole decimal 1..65535. Whitespace and control characters,
        # which the browser may strip, are refused anywhere.
        if any(ord(c) < 33 or ord(c) == 127 or c.isspace() for c in value):
            return False
        lower = value.lower()
        if lower == 'about:blank':
            return True
        for scheme in ('http://', 'https://'):
            if lower.startswith(scheme):
                return before_path(value[len(scheme):]) != ''
        host = before_path(value)
        if host.startswith('['):
            end = host.find(']')
            if end < 2 or any(c not in '0123456789abcdef:.' for c in host[1:end].lower()):
                return False
            port = host[end + 1:]
        else:
            name, colon, port = host.partition(':')
            if (name == '' or any(c not in 'abcdefghijklmnopqrstuvwxyz0123456789.-' for c in name.lower())
                    or ('.' not in name and name.lower() != 'localhost')):
                return False
            port = colon + port
        if port == '':
            return True
        digits = port[1:]
        return (port[0] == ':' and 0 < len(digits) <= 5
                and all(c in '0123456789' for c in digits) and 1 <= int(digits) <= 65535)
    no_flags = {}
    global_flags = {'--json': False}  # True: the flag takes a value.
    commands = {
        'open': no_flags, 'goto': no_flags, 'navigate': no_flags,
        'back': no_flags, 'forward': no_flags, 'reload': no_flags,
        'click': {'--new-tab': False, '--human': False}, 'dblclick': no_flags,
        'fill': no_flags, 'type': {'--clear': False, '--delay': True},
        'hover': no_flags, 'focus': no_flags, 'check': no_flags, 'uncheck': no_flags,
        'select': no_flags, 'drag': {'--human': False}, 'tap': no_flags, 'swipe': no_flags,
        'press': no_flags, 'key': no_flags, 'keydown': no_flags, 'keyup': no_flags,
        'keyboard': no_flags, 'highlight': no_flags,
        'scroll': {'-s': True, '--selector': True},
        'scrollintoview': no_flags, 'scrollinto': no_flags,
        'wait': {'--timeout': True, '-u': True, '--url': True, '-l': True, '--load': True,
                 '-t': True, '--text': True},
        'snapshot': {'-i': False, '--interactive': False, '-c': False, '--compact': False,
                     '-C': False, '-u': False, '-d': True, '--depth': True, '-s': True,
                     '--selector': True, '--delta': False, '--full': False},
        'get': no_flags, 'is': no_flags, 'find': {'--exact': False, '--name': True},
        'mouse': {'--duration': True, '--steps': True, '--seed': True, '--human': False},
        'tab': {'--label': True}, 'window': no_flags, 'frame': no_flags, 'dialog': no_flags,
        'close': no_flags, 'quit': no_flags, 'exit': no_flags,
    }
    subcommands = {
        'get': ('text', 'value', 'attr', 'url', 'title', 'count', 'box', 'styles', 'html'),
        'is': ('visible', 'enabled', 'checked'),
        'keyboard': ('type', 'inserttext'),
        'mouse': ('move', 'down', 'up', 'wheel'),
        'window': ('new',),
        'dialog': ('accept', 'dismiss', 'status'),
    }
    command = None
    positional = []
    value_next = False
    for arg in args:
        if arg.startswith('-'):
            # A flag value never starts with a dash: the CLI would read it as a flag.
            takes = None if value_next else (commands[command] if command else {}).get(arg, global_flags.get(arg))
            if takes is None:
                refuse()
            value_next = takes
        elif value_next:
            value_next = False
        elif command is None:
            if arg not in commands:
                refuse()
            command = arg
        else:
            positional.append(arg)
    if command is None or value_next:
        refuse()
    if command in subcommands and positional[:1] not in [[sub] for sub in subcommands[command]]:
        refuse()
    if command in ('open', 'goto', 'navigate') and not (positional and page_url(positional[0])):
        refuse()  # A bare open relaunches the browser with default options.
    if command == 'tab' and positional[:1] == ['new'] and len(positional) > 1 and not page_url(positional[1]):
        refuse()
    # The pinned config must still be the empty one written at prepare; it
    # replaces every default config file.
    config = root / 'config.json'
    try:
        intact = (not config.is_symlink() and config.is_file()
                  and config.stat().st_uid == os.getuid() and config.read_text().strip() == '{}')
    except OSError:
        intact = False
    if not intact:
        refuse()
    # The daemon inherits the CLI's environment and reads launch options from
    # it, so the child gets an environment built from this list only.
    child_env = {key: value for key, value in os.environ.items()
                 if key in ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'TERM', 'TZ',
                            'TMPDIR', 'SHELL', 'PWD') or key.startswith('LC_')}
    for key in ('AGENT_BROWSER_IDLE_TIMEOUT_MS', 'AGENT_BROWSER_DEFAULT_TIMEOUT'):
        # Part of the daemon's fingerprint: a changed value restarts it.
        if os.environ.get(key, '').isdigit():
            child_env[key] = os.environ[key]
    raw_no_auto_dialog = os.environ.get('AGENT_BROWSER_NO_AUTO_DIALOG')
    if raw_no_auto_dialog is not None:
        # Non-routing daemon fingerprint boolean: match agent-browser 0.39.3's
        # env_var_is_truthy semantics (everything except 0/false/no/"" is true)
        # and normalize to "1"/"0" so truthy forms like "yes" never restart it.
        child_env['AGENT_BROWSER_NO_AUTO_DIALOG'] = (
            '0' if raw_no_auto_dialog.lower() in ('0', 'false', 'no', '') else '1'
        )
    if os.environ.get('AGENT_BROWSER_ENCRYPTION_KEY'):
        child_env['AGENT_BROWSER_ENCRYPTION_KEY'] = os.environ['AGENT_BROWSER_ENCRYPTION_KEY']
    child_env['AGENT_BROWSER_SOCKET_DIR'] = str(root / 'sockets')
    child_env['AGENT_BROWSER_CONFIG'] = str(config)
    child_env['AGENT_BROWSER_RESTORE_SAVE'] = 'never'
if verify.exists() and active.read_text().strip() != name:
    raise RuntimeError('Snapshot the current browser before changing sessions')
sys.argv = [sys.argv[0], '--session', name, *args]
def publish_active(value):
    """Required: the same plain selection, published as a new private regular inode
    on every invocation under this lock before the real CLI can run. A close proof
    links to exactly this inode, so any later publication supersedes that proof."""
    temporary = root / ('.active-session-' + os.urandom(12).hex())
    fd = os.open(str(temporary), os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w') as output:
            output.write(value)
            output.flush()
            info = os.fstat(output.fileno())
        os.replace(str(temporary), str(active))
    except BaseException:
        try: os.unlink(str(temporary))
        except OSError: pass
        raise
    return (info.st_dev, info.st_ino)
active_identity = publish_active(name)
def write_receipt(filename, value):
    temporary = None
    created = False
    try:
        temporary = root / ('.wrapper-receipt-' + os.urandom(12).hex())
        fd = os.open(str(temporary), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        created = True
        with os.fdopen(fd, 'w') as output:
            __import__('json').dump(value, output)
        os.replace(temporary, root / filename)
    except Exception:
        pass
    finally:
        if temporary is not None and created:
            try:
                temporary.unlink(missing_ok=True)
            except Exception:
                pass


def invocation_idle_env():
    # The wrapped command's declaration, not the separate probe's environment
    # or the effective configuration of a possibly pre-existing daemon.
    raw = os.environ.get('AGENT_BROWSER_IDLE_TIMEOUT_MS')
    if raw is None: return 'unset'
    if len(raw) > 128: return 'unparsed'
    value = raw.strip()
    if value.startswith('+'): value = value[1:]
    if not value or any(c < '0' or c > '9' for c in value): return 'unparsed'
    timeout = int(value)
    if timeout > 18446744073709551615: return 'unparsed'
    return 'disabled' if timeout == 0 else 'lt_15m' if timeout < 900000 else '15m' if timeout == 900000 else 'gt_15m'

def own_process_identity():
    """Private [1, PID, start ticks] for an exact-incarnation check; never exported."""
    try:
        fd = os.open('/proc/self/stat', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except Exception:
        return None
    data = b''
    try:
        info = os.fstat(fd)
        if __import__('stat').S_ISREG(info.st_mode) and info.st_uid == os.getuid():
            data = os.read(fd, 4097)
    except Exception:
        data = b''
    try:
        os.close(fd)
    except Exception:
        return None  # Best effort: omit only the identity, never the receipt.
    try:
        if not 0 < len(data) <= 4096:
            return None
        # The command name can contain spaces and parentheses; fields follow the last ')'.
        head = data.find(b' (')
        close = data.rfind(b')')
        fields = data[close + 1:].split()
        if head < 1 or close < head or data[:head] != str(os.getpid()).encode() or len(fields) < 20:
            return None
        ticks = fields[19]  # Field 22, counted from the state at field 3.
        if not ticks.isdigit() or len(ticks) > 20 or int(ticks) > 18446744073709551615:
            return None
        return [1, os.getpid(), str(int(ticks))]
    except Exception:
        return None

def open_socket_at_return():
    """Private code for the selected socket when a wrapped OPEN returned 0, or before
    an exact CLOSE runs. Only lstat: never connect, read, signal or retry. Presence
    is not daemon health, idle state or a cause of a later capture failure."""
    # 0 unavailable, 1 owned socket, 2 missing in a valid scope,
    # 3 invalid scope/type/owner, 4 unreadable or other filesystem error.
    try:
        S = __import__('stat')
        try:
            parent = (root / 'sockets').lstat()
        except FileNotFoundError:
            return 3
        except OSError:
            return 4
        if not S.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
            return 3
        try:
            entry = (root / 'sockets' / (name + '.sock')).lstat()
        except FileNotFoundError:
            return 2
        except OSError:
            return 4
        return 1 if S.S_ISSOCK(entry.st_mode) and entry.st_uid == os.getuid() else 3
    except Exception:
        return 0

def close_target():
    """None only for an exact unprefixed close or close --all, in this root's own
    socket directory, config and default namespace, while the selected original
    socket is owned. Closing nothing or another namespace never earns a proof.
    Otherwise the first refusing check as a private c1 code (an index of
    BROWSER_CLOSE_PROOF_PUBLICATIONS): 0 argument shape, 1 namespace declared,
    2 managed routing changed, then that same socket lstat: 3 unmeasured,
    4 missing, 5 invalid, 6 unreadable. Never the argument, a value or a cause."""
    try:
        if sys.argv[3:] not in (['close'], ['close', '--all']):
            return 0
        if 'AGENT_BROWSER_NAMESPACE' in os.environ:
            return 1
        if any(os.environ.get(key) != str(root / leaf)
               for key, leaf in (('AGENT_BROWSER_SOCKET_DIR', 'sockets'), ('AGENT_BROWSER_CONFIG', 'config.json'))):
            return 2
        socket_code = open_socket_at_return()
        return None if socket_code == 1 else {2: 4, 3: 5, 4: 6}.get(socket_code, 3)
    except Exception:
        return 3

def publish_closed():
    """Optional private proof, under this lock after that exact close returned 0: a link
    to this invocation's own still-current selection inode, atomically replacing any
    older proof. Readers also require the socket to be absent. Failure never changes
    the CLI result; a later invocation's required publication supersedes it.
    Returns only whether that replacement itself returned; never raises."""
    temporary = None
    published = False
    try:
        temporary = root / ('.closed-session-' + os.urandom(12).hex())
        os.link(str(active), str(temporary), follow_symlinks=False)
        try:
            info = os.lstat(str(temporary))
            if (__import__('stat').S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
                    not info.st_mode & 0o077 and (info.st_dev, info.st_ino) == active_identity):
                os.replace(str(temporary), str(root / 'closed-session'))
                published = True
        finally:
            try: os.unlink(str(temporary))
            except OSError: pass
    except Exception:
        pass
    return published

def own_result(status, executed):
    """Private [1, result, elapsed bucket] of this wrapper's own return, timed only
    by this process's monotonic clock. Results: 0 exit0, 1 nonzero exit, 2 signal,
    3 verification gate. Not a compound shell result, daemon state or cause."""
    try:
        if type(status) is not int or wrapper_started is None: return None
        elapsed = time.monotonic() - wrapper_started
        if not 0 <= elapsed < float('inf'): return None
        if executed: result = 0 if status == 0 else 1 if status > 0 else 2
        elif status == 75: result = 3
        else: return None
        return [1, result, 0 if elapsed < 1 else 1 if elapsed < 10 else 2 if elapsed < 30 else 3 if elapsed < 60 else 4 if elapsed < 300 else 5]
    except Exception:
        return None

def record_wrapper(phase, status=None, executed=False, close_code=None):
    """Atomically record finite wrapper state without changing CLI admission or its result."""
    # Diagnostic only, in the existing private ephemeral root. Never store argv,
    # targets or output; the reader exports session equality, not its name.
    try:
        info = root.lstat()
        if not __import__('stat').S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return
        action = 'other'
        # Declared first-verb category only, never the token or later arguments.
        command = 'unparsed'
        option_prefix = False
        args = iter(sys.argv[1:])
        for arg in args:
            if arg == '--session':
                next(args, None)
            elif arg.startswith('--session='):
                continue
            elif arg.startswith('-'):
                option_prefix = True
                break  # Unknown option values must not be mistaken for actions.
            else:
                action = arg if arg in ('open', 'close') else 'other'
                command = arg if arg in ('wait', 'snapshot', 'screenshot', 'open', 'close', 'version') else 'other'
                break
        close_all = False
        if action == 'close':
            for arg in args:
                if arg == '--session':
                    next(args, None)
                elif arg == '--all':
                    close_all = True
                elif arg in ('--help', '-h'):
                    action = 'other'
        if sys.argv[3:] in (['--version'], ['-V']):
            action = 'version'
            option_prefix = False
            command = 'version'
        socket_at_return = None
        if action == 'open' and phase == 'completed' and executed and type(status) is int and status == 0:
            socket_at_return = open_socket_at_return()
        value = dict(v=1, open_receipt_support=1, close_receipt_support=1, close_all=close_all, session_key=__import__('hashlib').sha256(name.encode('utf-8')).hexdigest(), action=action, phase=phase,
                     exit=status, at=int(time.time() * 1000))
        if action == 'open':
            value.update(idle_env_version=1, idle_env=invocation_idle_env())
        # Root-scoped retained observations, not proof of browser startup or of
        # no execution. A later version check must not erase a returned CLI call.
        previous_fd = None
        result = own_result(status, executed) if phase == 'completed' else None
        try:
            previous_fd = os.open(str(root / 'wrapper-receipt.json'), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            previous_info = os.fstat(previous_fd)
            if not __import__('stat').S_ISREG(previous_info.st_mode) or previous_info.st_uid != os.getuid() or previous_info.st_mode & 0o077 or not 0 < previous_info.st_size <= 512:
                raise ValueError('Unavailable receipt')
            previous = json.loads(os.read(previous_fd, 513))
            history = previous.get('history')
            if isinstance(history, list) and len(history) == 3 and type(history[0]) is int and history[0] == 1 and type(history[1]) is bool and type(history[2]) is bool and (not history[2] or history[1]):
                value['history'] = [1, history[1] or (executed and action != 'version'), history[2] or (executed and option_prefix)]
            # Carry only the immediately preceding wrapper's own valid result, and only
            # when it COMPLETED for this same session; anything else stays unmeasured.
            carried = previous.get('lr')
            if (phase == 'started' and previous.get('v') == 1 and previous.get('phase') == 'completed' and
                    previous.get('session_key') == value['session_key'] and isinstance(carried, list) and
                    len(carried) == 3 and all(type(code) is int for code in carried) and carried[0] == 1 and
                    0 <= carried[1] <= 3 and 0 <= carried[2] <= 5):
                result = carried
        except Exception:
            pass  # Legacy, missing and unreadable history remains unmeasured.
        finally:
            if previous_fd is not None: os.close(previous_fd)
        latest = value
        if phase == 'started':
            identity = own_process_identity()
            # Optional; omitted rather than displacing fields at the reader's 512-byte cap.
            if identity is not None and len(json.dumps(dict(value, process=identity))) <= 512:
                latest = dict(value, process=identity)
        # Fixed k1 code, added only after the identity fits and omitted rather
        # than displacing any field at the same cap. Not execution or a cause.
        classified = dict(latest, k1=('wait', 'snapshot', 'screenshot', 'open', 'close', 'version', 'other', 'unparsed').index(command))
        if len(json.dumps(classified)) <= 512:
            latest = classified
        # Latest-command receipt only, appended last and omitted at the same cap.
        if result is not None and len(json.dumps(dict(latest, lr=result))) <= 512:
            latest = dict(latest, lr=result)
        # e1: exact normalized STARTED eval declaration only. Never read stdin or
        # record the argument. Append last without displacing earlier receipt fields.
        if phase == 'started' and len(sys.argv) == 5 and sys.argv[1:4] == ['--session', name, 'eval']:
            if sys.argv[4] == '--stdin':
                declaration = 2
            elif sys.argv[4] and not sys.argv[4].startswith('-'):
                declaration = 1
            else:
                declaration = None
            if declaration is not None and len(json.dumps(dict(latest, e1=declaration))) <= 512:
                latest = dict(latest, e1=declaration)
        # Keep wrapped open/close observations even after version/other commands.
        # These are observations, not proof that a browser is still running.
        write_receipt('wrapper-receipt.json', latest)
        if action == 'open':
            opened = value
            # Only in this OPEN's own completion record; omitted rather than
            # displacing fields at the reader's 512-byte cap.
            if socket_at_return is not None and len(json.dumps(dict(value, os1=socket_at_return))) <= 512:
                opened = dict(value, os1=socket_at_return)
            # Exact informational tokens anywhere in this normalized invocation,
            # which pinned CLIs scan before daemon startup: 1 help, 2 version.
            # A declaration only, not the CLI's effective result or daemon state.
            # Appended last and omitted rather than displacing any field at the cap.
            tokens = sys.argv[1:]
            informational = (1 if '--help' in tokens or '-h' in tokens else 0) + (2 if '--version' in tokens or '-V' in tokens else 0)
            if len(json.dumps(dict(opened, o1=informational))) <= 512:
                opened = dict(opened, o1=informational)
            # Only beside a plain successful OPEN whose selected socket was missing
            # at return: this wrapped CLI's own AGENT_BROWSER_SOCKET_DIR declaration,
            # 0 exactly this root's managed directory, 1 unset or empty, 2 any other
            # value. Never the value, nor where the CLI or daemon actually routed.
            # Appended last and omitted rather than displacing any field at the cap.
            if opened.get('os1') == 2 and opened.get('o1') == 0:
                try:
                    declared_dir = os.environ.get('AGENT_BROWSER_SOCKET_DIR')
                    directory_code = 0 if declared_dir == str(root / 'sockets') else 1 if not declared_dir else 2
                    if len(json.dumps(dict(opened, sd1=directory_code))) <= 512:
                        opened = dict(opened, sd1=directory_code)
                except Exception:
                    pass
            write_receipt('open-receipt.json', opened)
        elif action == 'close':
            closed = value
            # c1: only this executed CLOSE's own exit-0 completion, the closed code of
            # the proof decision above (7 publication failed, 8 published). Omitted
            # rather than displacing any field at the reader's 512-byte cap.
            if (phase == 'completed' and executed and type(status) is int and status == 0 and
                    type(close_code) is int and 0 <= close_code <= 8 and
                    len(json.dumps(dict(value, c1=close_code))) <= 512):
                closed = dict(value, c1=close_code)
            write_receipt('close-receipt.json', closed)
    except Exception:
        pass

try:
    wrapper_started = time.monotonic()
except Exception:
    wrapper_started = None
record_wrapper('started')
verify = root / 'verify-required'
# Keep the last successful terminal environment as the handoff baseline.
# Session names are normalized above; checkpoint encryption does not route the
# browser.
environment = {key: value for key, value in os.environ.items()
               if key.startswith('AGENT_BROWSER_') and key not in
               ('AGENT_BROWSER_SESSION', 'AGENT_BROWSER_ENCRYPTION_KEY')}
environment_digest = hashlib.sha256(json.dumps(environment, sort_keys=True).encode()).hexdigest()
environment_path = root / 'runtime-env-hash'
if verify.exists():
    args = sys.argv[1:]
    # Only presentation flags are allowed on this one required snapshot. Other
    # global options can redirect the CLI or restart its existing daemon.
    snapshot_args = args[2:]  # --session and its normalized name are above.
    routing_changed = bool(os.environ.get('AGENT_BROWSER_NAMESPACE')) or any(
        os.environ.get(key) != str(root / leaf)
        for key, leaf in (('AGENT_BROWSER_SOCKET_DIR', 'sockets'), ('AGENT_BROWSER_CONFIG', 'config.json')))
    routing_changed = routing_changed or not environment_path.exists() or environment_path.read_text() != environment_digest
    if routing_changed or snapshot_args.count('snapshot') != 1 or any(
        arg not in ('snapshot', '-i', '--interactive', '-c', '--compact', '--json') for arg in snapshot_args):
        print('Browser handoff resumed; this command was not executed. Run agent-browser snapshot -i first in this same session with its original environment. Only interactive, compact and JSON output flags are supported until verification finishes. This is a handoff verification gate, not a socket failure; do not reload, switch sessions, or repair the browser.', file=sys.stderr)
        record_wrapper('completed', 75)
        sys.exit(75)
    def existing_daemon_identity():
        sock_path = root / 'sockets' / (name + '.sock')
        pid_path = root / 'sockets' / (name + '.pid')
        try:
            st = sock_path.lstat()
            sock_id = (st.st_dev, st.st_ino, getattr(st, 'st_ctime_ns', st.st_ctime))
        except OSError:
            sock_id = None
        try:
            pid_text = pid_path.read_text().strip()
        except OSError:
            pid_text = None
        return (sock_id, pid_text)
    daemon_before = existing_daemon_identity()
    result = __import__('subprocess').run([%r, *args], close_fds=True, env=child_env)
    daemon_after = existing_daemon_identity()
    if result.returncode == 0 and daemon_before[0] is not None and daemon_after != daemon_before:
        print('Browser handoff verification detected a restarted browser daemon; refusing to clear verification.', file=sys.stderr)
        record_wrapper('completed', 75, True)
        sys.exit(75)
    if result.returncode == 0:
        verify.unlink(missing_ok=True)
    record_wrapper('completed', result.returncode, True)
    sys.exit(result.returncode)
closing = close_target()  # Snapshot before the close can remove the socket.
result = __import__('subprocess').run([%r, *sys.argv[1:]], close_fds=True, env=child_env)
if result.returncode == 0:
    environment_path.write_text(environment_digest)
    environment_path.chmod(0o600)
    if closing is None:
        closing = 8 if publish_closed() else 7
record_wrapper('completed', result.returncode, True, closing)
sys.exit(result.returncode)
''' % (str(root), real, real)
        path = gate_bin / 'agent-browser'
        path.write_text(wrapper)
        path.chmod(0o700)
        # Bash commands can call the real CLI by absolute path and skip PATH.
        # Guard each command in the E2B shell, including nested Bash scripts.
        # The wrapper remains the serialized gate for ordinary CLI calls.
        guard = '''_hackerai_browser_guard() {
  case "$1" in
    *agent-browser*)
      if [[ "$1" =~ (^|[[:space:]])/[^[:space:]]*/agent-browser([[:space:]]|$) ]]; then
        printf 'Use agent-browser from PATH so human handoff remains enforced.\\n' >&2
        exit 75
      fi
      while [[ -e %s ]]; do sleep 0.2; done
      ;;
  esac
}
trap '_hackerai_browser_guard "$BASH_COMMAND"' DEBUG
''' % str(root / 'paused')
        guard_path = shim_root / 'guard.sh'
        guard_path.write_text(guard)
        guard_path.chmod(0o700)
        try:
            # Initialize only this newly prepared private root, before bootstrap.
            with os.fdopen(os.open(str(root / 'wrapper-receipt.json'), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as output:
                json.dump({'history':[1,False,False]}, output)
        except Exception:
            pass  # Optional diagnostics cannot prevent browser preparation.
        subprocess.run([str(path), '--version'], env=os.environ,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=10, check=True)
    try:
        # Survives worker termination; stops promptly after ordinary cleanup.
        # The prepare launcher keeps the source in argv[0] for the expiry worker.
        subprocess.Popen([sys.executable, '-c', sys.argv[0], 'expire', directory, sys.argv[3]],
                         start_new_session=True, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         close_fds=True)
    except BaseException:
        shutil.rmtree(root)
        shutil.rmtree(shim_root, ignore_errors=True)
        raise
    if sys.argv[-1] == 'gate':
        print(os.environ.get('PATH', ''))
elif action == 'expire':
    deadline = float(sys.argv[3])
    while root.exists() and time.time() < deadline:
        time.sleep(min(5, max(0, deadline - time.time())))
    cleanup()
elif action == 'cleanup':
    cleanup(report=True)
elif action == 'status':
    validate()
    name = (root / 'active-session').read_text().strip()
    if not name or len(name) > 80 or any(c in name for c in '/\x00\r\n'):
        raise RuntimeError('Invalid browser session name')
    path = root / 'sockets' / (name + '.sock')
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise RuntimeError('Browser daemon unavailable')
    # Query the existing daemon directly. Invoking the CLI can auto-start or
    # reconfigure it; a completion probe must never create or relaunch a browser.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(2)
        connection.connect(str(path))
        connection.sendall(b'{"id":"handoff-status","action":"stream_status"}\n')
        with connection.makefile('rb') as response:
            line = response.readline(65537)
            if not line or len(line) > 65536:
                raise RuntimeError('Invalid browser status')
            result = json.loads(line)
            output = json.dumps(result)
            if isinstance(result, dict) and len(output) + 1 <= 65536:
                result['hackerai_env_idle_timeout'] = ambient_idle_timeout()
                observed = json.dumps(result)
                # Optional metadata must not push a valid status past its existing cap.
                if len(observed) + 1 <= 65536: output = observed
            print(output)
elif action in ('pause', 'resume'):
    validate()
    fd = os.open(str(root / 'gate.lock'), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        if action == 'pause':
            deadline = time.monotonic() + 8
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise RuntimeError('Browser command is busy')
                    time.sleep(0.1)
            (root / 'paused').touch(mode=0o600)
        else:
            fcntl.flock(fd, fcntl.LOCK_EX)
            (root / 'verify-required').write_text('')
            (root / 'paused').unlink(missing_ok=True)
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
elif action == 'save-login':
    # Worker only: export the live session the user signed in to by talking
    # directly to its running daemon socket. Never invoke the CLI here:
    # ensure_daemon() kills and restarts a live browser whenever its config
    # fingerprint (such as AGENT_BROWSER_IDLE_TIMEOUT_MS) differs from the
    # caller's environment, and starts a blank browser on a dead socket.
    validate()
    name = session_name(sys.argv[3])
    socket_path = root / 'sockets' / (name + '.sock')
    try:
        info = socket_path.lstat()
    except FileNotFoundError:
        sys.exit(3)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        sys.exit(3)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(20)
        try:
            connection.connect(str(socket_path))
        except OSError:
            sys.exit(3)
        directory = transfer_directory()
        try:
            payload = (json.dumps({
                'id': 'saved-login-export',
                'action': 'state_save',
                'path': str(directory / 'state.json'),
            }) + '\n').encode('utf-8')
            try:
                connection.sendall(payload)
                with connection.makefile('rb') as response:
                    line = response.readline(65537)
            except OSError:
                sys.exit(5)
            if not line or len(line) > 65536:
                sys.exit(5)
            try:
                reply = json.loads(line)
            except ValueError:
                sys.exit(5)
            if not isinstance(reply, dict) or reply.get('success') is not True:
                if isinstance(reply, dict) and reply.get('error') == 'Browser not launched':
                    sys.exit(3)
                sys.exit(5)
            # agent-browser 0.39.3 auto-launches a blank Chrome when the page
            # process died while the daemon stayed up. Never treat a relaunch as
            # a valid export, and close the blank browser before exiting 3.
            data = reply.get('data')
            lifecycle = data.get('lifecycle') if isinstance(data, dict) else None
            if (
                not isinstance(lifecycle, dict)
                or lifecycle.get('launched') is True
                or lifecycle.get('relaunchedBrowser') is True
                or lifecycle.get('reused') is not True
            ):
                try:
                    connection.settimeout(5)
                    connection.sendall(b'{"id":"saved-login-close-blank","action":"close"}\n')
                    with connection.makefile('rb') as close_response:
                        close_response.readline(65537)
                except OSError:
                    pass
                sys.exit(3)
            sealed = directory / 'state.json.enc'
            # A daemon started without a key writes plaintext; never export that.
            if (directory / 'state.json').exists() or not sealed.exists():
                sys.exit(4)
            info = sealed.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_size > 4194304:
                sys.exit(4)
            # Protect only after the sealed export checks pass, so a rejected
            # plaintext export never registers the session.
            protect(name)
            print(__import__('base64').b64encode(sealed.read_bytes()).decode())
        finally:
            shutil.rmtree(directory, ignore_errors=True)
elif action == 'load-login':
    # Worker only: the state arrives sealed with the run key in this process's
    # environment and exists on disk only for the load call.
    validate()
    name = session_name(sys.argv[3])
    policy = os.environ.get('HACKERAI_BROWSER_ALLOWED_ORIGINS')
    if policy is not None:
        gate = hold_gate()
        navigation_policy(name, json.loads(policy))
    sealed = __import__('base64').b64decode(os.environ['HACKERAI_SAVED_LOGIN_STATE'], validate=True)
    protect(name)
    directory = transfer_directory()
    try:
        path = directory / 'state.json.enc'
        fd = os.open(str(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as output:
            output.write(sealed)
        cli(name, 'state', 'load', str(path))
        if policy is not None:
            set_active_session(name)
    finally:
        shutil.rmtree(directory, ignore_errors=True)
elif action == 'check-login':
    # Worker only: open the check page and report where it landed (origin and
    # path, never the query) and whether the identity marker appeared.
    validate()
    name = session_name(sys.argv[3])
    url, marker, names = sys.argv[4], sys.argv[5], json.loads(sys.argv[6])
    policy = os.environ.get('HACKERAI_BROWSER_ALLOWED_ORIGINS')
    allowed = None
    try:
        if policy is not None:
            gate = hold_gate()
            allowed = navigation_policy(name, json.loads(policy))
        result = check_page(name, url, marker, allowed)
        if policy is not None:
            try:
                # Before any action, so cookies lost at the first one are noticed.
                listed = lists_sign_in_cookie(name, url, names)
                write_login_memory(login_memory(name), {'cookies': bool(listed), 'last_good': None, 'cleared': None, 'cleared_at': 0})
            except Exception:
                pass
    except Exception:
        result = {'url': None, 'marker': None}
    print(json.dumps(result))
elif action == 'close-login':
    validate()
    name = session_name(sys.argv[3])
    cli(name, 'close', timeout=15)
    # A takeover of this session can no longer be verified by a snapshot, and
    # its marker would refuse every other session for the rest of the run.
    gate_fd = os.open(str(root / 'gate.lock'), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(gate_fd, fcntl.LOCK_EX)
        active = root / 'active-session'
        if active.is_file() and active.read_text().strip() == name:
            (root / 'verify-required').unlink(missing_ok=True)
    finally:
        fcntl.flock(gate_fd, fcntl.LOCK_UN)
        os.close(gate_fd)
elif action == 'get-url':
    validate()
    name = session_name(sys.argv[3])
    socket_path = root / 'sockets' / (name + '.sock')
    try:
        info = socket_path.lstat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
            sys.exit(3)
    except FileNotFoundError:
        sys.exit(3)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(5)
        try:
            connection.connect(str(socket_path))
            connection.sendall(b'{"id":"handoff-url","action":"url"}\n')
            with connection.makefile('rb') as response:
                line = response.readline(65537)
        except OSError:
            sys.exit(3)
    parsed = json.loads(line) if line else {}
    data = parsed.get('data') if isinstance(parsed, dict) else None
    raw_url = data.get('url') if isinstance(data, dict) else (parsed.get('url') if isinstance(parsed, dict) else None)
    origin = origin_of(raw_url) if isinstance(raw_url, str) else None
    if not origin:
        print(json.dumps({'url': None}))
    else:
        parts = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit(raw_url)
        print(json.dumps({'url': origin + (parts.path or '/')}))
elif action == 'broker-action':
    validate()
    name = session_name(sys.argv[3])
    spec = json.loads(os.environ['HACKERAI_BROWSER_BROKER_ACTION'])
    op = spec.get('action')
    if op == 'screenshot':
        # Saved values are masked in text only, so no page image may leave.
        print(json.dumps({'ok': False, 'error': 'Page images are not available in a protected browser session. Use snapshot or get_text.'}))
        sys.exit(0)
    gate = hold_gate()
    # The CLI recognizes flags anywhere in argv, even in a selector or value.
    # Only the broker may add flags. Reject ambiguous input before any CLI call.
    # The type subcommand still interprets its own two options inside a batch.
    form = op in ('fill', 'type', 'select')
    args = [v for k,v in spec.items() if not (form and k == 'value')]
    if (any(str(value).startswith('-') for value in (name, *args)) or
            (op == 'type' and spec.get('value') in ('--clear', '--delay'))):
        print(json.dumps({'ok': False, 'error': 'Browser arguments cannot start with a dash.'}))
        sys.exit(0)
    verify = root / 'verify-required'
    active = root / 'active-session'
    resuming = verify.exists()
    recovery = op in ('back', 'open', 'close')
    if resuming and (not active.is_file() or active.read_text().strip() != name or
                     (op != 'snapshot' and not (recovery and verify.read_text() == 'blocked'))):
        print(json.dumps({'ok': False, 'error': 'Take a fresh snapshot of the resumed browser session first.'}))
        sys.exit(0)
    try:
        resumed_daemon = daemon_generation(name) if resuming else None
        allowed_origins = navigation_policy(name, spec.get('allowedOrigins'), resumed_daemon)
    except Exception:
        print(json.dumps({'ok': False, 'error': 'Navigation policy unavailable.'}))
        sys.exit(0)
    protect(name)
    set_active_session(name)
    if op != 'close':
        watched_login = spec.get('login')
    before_url = current_url(name)
    def blocked_page(url):
        # A blocked document has no admissible snapshot. Keep the guard and
        # only authorize a recovery operation on this same verified daemon.
        if resuming and op == 'snapshot' and daemon_generation(name) == resumed_daemon:
            verify.write_text('blocked')
        answer({'ok': False, 'blocked': True, 'blockedOrigin': origin_of(url)}, url)
        sys.exit(0)

    safe_before = page_location(before_url) if origin_of(before_url) in allowed_origins else ''
    if not recovery and not safe_before and before_url != 'about:blank':
        blocked_page(before_url)
    if op == 'open':
        target = spec.get('url', '')
        target_origin = origin_of(target)
        if not target_origin or target_origin not in allowed_origins:
            print(json.dumps({'ok': False, 'blocked': True, 'blockedOrigin': target_origin, 'url': safe_before or 'about:blank'}))
            sys.exit(0)
        cli(name, 'open', target, timeout=45)
        output = ''
    elif op == 'close':
        cli(name, 'close', timeout=15)
        if resuming: verify.unlink()
        print(json.dumps({'ok': True, 'closed': True}))
        sys.exit(0)
    elif op == 'snapshot':
        output = take_snapshot(name)
    elif op in ('click', 'dblclick', 'hover', 'focus', 'check', 'uncheck'):
        output = cli(name, op, str(spec['target']), capture=True, timeout=20).stdout.decode('utf-8', 'replace')
    elif op in ('fill','type','select'):
        argv = [op, str(spec['target']), str(spec['value'])]
        if op == 'type' and spec.get('clear'): argv.append('--clear')
        output = cli(name, *argv, capture=True, timeout=20).stdout.decode('utf-8', 'replace')
    elif op == 'press':
        output = cli(name, 'press', str(spec['key']), capture=True, timeout=15).stdout.decode('utf-8', 'replace')
    elif op == 'scroll':
        argv = ['scroll', str(spec.get('direction', 'down'))]
        if isinstance(spec.get('amount'), int): argv.append(str(spec['amount']))
        if isinstance(spec.get('selector'), str) and spec['selector']: argv.extend(['-s', spec['selector']])
        output = cli(name, *argv, capture=True, timeout=15).stdout.decode('utf-8', 'replace')
    elif op == 'wait':
        argv = ['wait']
        if isinstance(spec.get('timeoutMs'), int): argv.extend(['--timeout', str(spec['timeoutMs'])])
        if isinstance(spec.get('text'), str) and spec['text']: argv.extend(['--text', spec['text']])
        elif isinstance(spec.get('url'), str) and spec['url']: argv.extend(['--url', spec['url']])
        elif isinstance(spec.get('load'), str) and spec['load']: argv.extend(['--load', spec['load']])
        elif isinstance(spec.get('selector'), str) and spec['selector']: argv.append(spec['selector'])
        output = cli(name, *argv, capture=True, timeout=35).stdout.decode('utf-8', 'replace')
    elif op in ('back', 'forward', 'reload'):
        # Navigation stdout may echo the full destination, including its query.
        cli(name, op, timeout=30)
        output = ''
    elif op == 'get_text':
        target = str(spec.get('target') or 'body')
        output = cli(name, 'get', 'text', target, capture=True, timeout=15).stdout.decode('utf-8', 'replace')
    elif op == 'get_url':
        output = page_location(before_url)
    elif op == 'get_title':
        output = cli(name, 'get', 'title', capture=True, timeout=10).stdout.decode('utf-8', 'replace').strip()
    elif op == 'get_value':
        output = cli(name, 'get', 'value', str(spec['target']), capture=True, timeout=10).stdout.decode('utf-8', 'replace')
    else:
        raise RuntimeError('Unsupported protected browser action')
    after_url = current_url(name)
    after_origin = origin_of(after_url)
    if after_url.lower() != 'about:blank' and (not after_origin or after_origin not in allowed_origins):
        blocked_page(after_url)
    # Read last, so whatever the action changed is already in the state. The
    # worker masks these values in this same result before anyone sees it.
    state = read_browser_state(name, allowed_origins)
    if state is None:
        print(json.dumps({'ok': False, 'error': '${BROWSER_STATE_UNCHECKED}'}))
        sys.exit(0)
    if resuming:
        if daemon_generation(name) != resumed_daemon:
            print(json.dumps({'ok': False, 'error': 'Browser session changed during handoff.'}))
            sys.exit(0)
        if op == 'snapshot':
            verify.unlink()
        else:
            # A recovery navigation succeeded. Inspect its new page before acting.
            verify.write_text('')
    answer({'ok': True, 'url': page_location(after_url), 'output': output, 'state': state}, after_url)
else:
    raise RuntimeError('Unknown browser session action')
`;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Drop blank and full-line `#` comment lines outside triple-quoted strings so
 * the inlined `python3 -c` argument stays well below Linux's 128 KiB limit
 * while keeping comments readable in source and leaving embedded strings intact.
 */
function compactPythonSource(source: string): string {
  const out: string[] = [];
  let triple: "'''" | '"""' | null = null;
  for (const line of source.split(/\r?\n/)) {
    if (triple === null) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
    }
    out.push(line);
    let i = 0;
    while (i < line.length) {
      if (triple === null) {
        if (line[i] === "#") break;
        const next3 = line.slice(i, i + 3);
        if (next3 === "'''" || next3 === '"""') {
          triple = next3;
          i += 3;
          continue;
        }
        if (line[i] === "'" || line[i] === '"') {
          const q = line[i];
          i += 1;
          while (i < line.length && line[i] !== q) {
            i += line[i] === "\\" ? 2 : 1;
          }
          i += 1;
          continue;
        }
        i += 1;
      } else {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line.slice(i, i + 3) === triple) {
          triple = null;
          i += 3;
          continue;
        }
        i += 1;
      }
    }
  }
  return out.join("\n");
}

const COMPACT_BROWSER_SESSION_PROGRAM = compactPythonSource(
  BROWSER_SESSION_PROGRAM,
);

/** Quote a sandbox lifecycle command without embedding authentication data. */
export function browserSessionCommand(
  action: "prepare" | "cleanup" | "pause" | "resume" | "status",
  directory: string,
  expiresAt: number,
  gate = false,
): string {
  const args = [COMPACT_BROWSER_SESSION_PROGRAM, action, directory];
  if (action === "prepare") {
    // Pass the source once and retain it for the watchdog on pre-3.10 Python.
    args.unshift(
      "import sys; sys.argv[0] = sys.argv.pop(1); exec(sys.argv[0])",
    );
    args.push(String(expiresAt / 1000));
    args.push(gate ? "gate" : "");
  }
  return `python3 -c ${args.map(quote).join(" ")}`;
}

/**
 * Worker-only saved login commands. Arguments are a session name, a check URL,
 * a marker and sign-in cookie names, never a value: load-login reads its sealed state from the
 * HACKERAI_SAVED_LOGIN_STATE environment variable.
 */
export function savedLoginCommand(
  action:
    "save-login" | "load-login" | "check-login" | "close-login" | "get-url",
  directory: string,
  sessionName: string,
  check?: { url: string; marker?: string; cookies?: string[] },
): string {
  const args = [
    COMPACT_BROWSER_SESSION_PROGRAM,
    action,
    directory,
    sessionName,
  ];
  if (action === "check-login" && check)
    args.push(
      check.url,
      check.marker ?? "",
      JSON.stringify(check.cookies ?? []),
    );
  return `python3 -c ${args.map(quote).join(" ")}`;
}

/** Worker-only broker command executed exclusively inside the isolated browser VM. */
export function brokerBrowserCommand(
  directory: string,
  sessionName: string,
): string {
  const args = [
    COMPACT_BROWSER_SESSION_PROGRAM,
    "broker-action",
    directory,
    sessionName,
  ];
  return `python3 -c ${args.map(quote).join(" ")}`;
}
