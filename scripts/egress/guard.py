"""In-process admission guard for a single trusted egress controller.

The guard is a deny-only filter: it decides whether the controller may send one
request for a run to a target, and it never sends, retries or probes anything
itself. Runs and targets are opaque, server-owned labels fixed at construction;
the guard never resolves hostnames or accepts user-supplied destinations.

``admit`` answers with an HTTP-style status:

* 200 - allowed; one unit of both the run and the target budget is consumed.
* 403 - unknown run, unknown target, or target outside the run's scope.
* 423 - the run is paused, or the target is under a safety hold.
* 429 - the run or the target budget for the rolling window is exhausted.

Checks run in that order, so a denied request never consumes budget. Both
budgets are checked and consumed under one lock, so concurrent callers can
never exceed either limit.

``observe`` reports an upstream response. A 429 or 503 places a shared hold on
the target: a valid delta-seconds ``Retry-After`` holds it for at least that
long (and at least ``MIN_HOLD_SECONDS``); a missing or invalid value, including
the HTTP-date form, holds it until ``clear_hold``. Holds only ever lengthen: a
later shorter delay, a success, or ``clear_hold`` never shortens a timed hold.
``pause``/``resume`` stop a run independently of holds and budgets.

Standard library only; Python 3.12+.
"""

from __future__ import annotations

import math
import re
import threading
import time
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass

ALLOW = 200
FORBIDDEN = 403
HELD = 423
OVER_LIMIT = 429

HOLD_STATUSES = frozenset({429, 503})

# Bounds that keep configuration and per-label state finite.
MAX_LABELS = 256  # distinct runs, and distinct targets, per guard
MAX_LIMIT = 10_000  # requests per window, per run or per target
MAX_WINDOW_SECONDS = 86_400
MIN_HOLD_SECONDS = 1.0  # floor for a timed hold, so Retry-After: 0 is not a bypass
MAX_RETRY_AFTER_DIGITS = 12  # longer values are treated as invalid (manual release)

_LABEL = re.compile(r"[a-z0-9][a-z0-9._:-]{0,63}", re.ASCII)
_DELTA_SECONDS = re.compile(r"[ \t]*([0-9]+)[ \t]*", re.ASCII)


def parse_retry_after(value: str | None) -> int | None:
    """Return a delta-seconds Retry-After value, or None if missing or invalid."""
    if not isinstance(value, str):
        return None
    match = _DELTA_SECONDS.fullmatch(value)
    if match is None or len(match.group(1)) > MAX_RETRY_AFTER_DIGITS:
        return None
    return int(match.group(1))


def check_label(kind: str, label: object) -> str:
    if not isinstance(label, str) or _LABEL.fullmatch(label) is None:
        raise ValueError(f"invalid {kind} label")
    return label


def _check_int(name: str, value: object, maximum: int) -> int:
    if type(value) is not int or not 1 <= value <= maximum:
        raise ValueError(f"{name} must be an integer from 1 to {maximum}")
    return value


@dataclass
class _Hold:
    until: float = -math.inf  # timed hold: active while now < until
    manual: bool = False  # active until clear_hold

    def active(self, now: float) -> bool:
        return self.manual or now < self.until


class Guard:
    def __init__(
        self,
        scopes: Mapping[str, set[str]],
        *,
        run_limit: int,
        target_limit: int,
        window_seconds: int,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if not isinstance(scopes, Mapping) or not scopes:
            raise ValueError("scopes must be a non-empty mapping of run to targets")
        if len(scopes) > MAX_LABELS:
            raise ValueError(f"at most {MAX_LABELS} runs")
        if not callable(clock):
            raise ValueError("clock must be callable")

        frozen: dict[str, frozenset[str]] = {}
        targets: set[str] = set()
        for run, allowed in scopes.items():
            check_label("run", run)
            if not isinstance(allowed, (set, frozenset)) or not allowed:
                raise ValueError(f"scope for run {run!r} must be a non-empty set")
            frozen[run] = frozenset(check_label("target", t) for t in allowed)
            targets |= frozen[run]
        if len(targets) > MAX_LABELS:
            raise ValueError(f"at most {MAX_LABELS} targets")

        self._scopes = frozen
        self._run_limit = _check_int("run_limit", run_limit, MAX_LIMIT)
        self._target_limit = _check_int("target_limit", target_limit, MAX_LIMIT)
        self._window = float(_check_int("window_seconds", window_seconds, MAX_WINDOW_SECONDS))
        self._clock = clock

        self._lock = threading.Lock()
        self._last_now = -math.inf
        # Each deque holds admission times inside the window, never more than its limit.
        self._run_log = {run: deque() for run in frozen}
        self._target_log = {target: deque() for target in targets}
        self._holds = {target: _Hold() for target in targets}
        self._paused: set[str] = set()

    def admit(self, run: str, target: str) -> int:
        scope = self._scopes.get(run) if isinstance(run, str) else None
        if scope is None or not isinstance(target, str) or target not in scope:
            return FORBIDDEN
        with self._lock:
            now = self._now()
            if run in self._paused or self._holds[target].active(now):
                return HELD
            run_log = self._prune(self._run_log[run], now)
            target_log = self._prune(self._target_log[target], now)
            if len(run_log) >= self._run_limit or len(target_log) >= self._target_limit:
                return OVER_LIMIT
            run_log.append(now)
            target_log.append(now)
            return ALLOW

    def observe(self, target: str, status: int, retry_after: str | None = None) -> None:
        self._known_target(target)
        if type(status) is not int or not 100 <= status <= 599:
            raise ValueError("status must be an HTTP status code")
        if status not in HOLD_STATUSES:
            return  # successes and other responses never release a hold
        delay = parse_retry_after(retry_after)
        with self._lock:
            now = self._now()
            hold = self._holds[target]
            if delay is None:
                hold.manual = True
            else:
                hold.until = max(hold.until, now + max(float(delay), MIN_HOLD_SECONDS))

    def clear_hold(self, target: str) -> None:
        """Release a manual hold. A timed hold still runs to its deadline."""
        self._known_target(target)
        with self._lock:
            self._holds[target].manual = False

    def pause(self, run: str) -> None:
        self._known_run(run)
        with self._lock:
            self._paused.add(run)

    def resume(self, run: str) -> None:
        self._known_run(run)
        with self._lock:
            self._paused.discard(run)

    def _now(self) -> float:
        raw = self._clock()
        if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
            raise RuntimeError("clock returned a non-finite value")
        # Never let a clock step backwards shorten a hold or reopen a budget.
        self._last_now = max(self._last_now, float(raw))
        return self._last_now

    def _prune(self, log: deque, now: float) -> deque:
        cutoff = now - self._window
        while log and log[0] <= cutoff:
            log.popleft()
        return log

    def _known_run(self, run: object) -> None:
        if not isinstance(run, str) or run not in self._scopes:
            raise ValueError("unknown run")

    def _known_target(self, target: object) -> None:
        if not isinstance(target, str) or target not in self._holds:
            raise ValueError("unknown target")
