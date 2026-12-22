"""Unit tests for the egress admission guard. Standard library only, no network,
deterministic fake clocks. Run with:

    python3 -I -B -m unittest discover -s scripts/egress/tests -p 'test_*.py'
"""

import sys
import threading
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import guard  # noqa: E402
from guard import ALLOW, FORBIDDEN, HELD, OVER_LIMIT, Guard  # noqa: E402


class FakeClock:
    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def make(run_limit=100, target_limit=100, window=60, scopes=None):
    clock = FakeClock()
    scopes = scopes or {"run-a": {"api", "cdn"}, "run-b": {"api"}}
    g = Guard(
        scopes,
        run_limit=run_limit,
        target_limit=target_limit,
        window_seconds=window,
        clock=clock,
    )
    return g, clock


class ConfigTests(unittest.TestCase):
    def test_rejects_invalid_config(self):
        ok = {"run_limit": 1, "target_limit": 1, "window_seconds": 1}
        bad_scopes = [
            {},
            {"run-a": set()},
            {"run-a": ["api"]},
            {"Run A": {"api"}},
            {"run-a": {"https://api.example.com"}},
            {"run-a": {"api.example.com/path"}},
            {"run-a": {""}},
            {"run-a": {"x" * 65}},
            {f"r{i}": {"api"} for i in range(guard.MAX_LABELS + 1)},
            {"run-a": {f"t{i}" for i in range(guard.MAX_LABELS + 1)}},
        ]
        for scopes in bad_scopes:
            with self.subTest(scopes=str(scopes)[:60]), self.assertRaises(ValueError):
                Guard(scopes, **ok)
        for name, value in [
            ("run_limit", 0),
            ("run_limit", True),
            ("run_limit", 1.0),
            ("target_limit", -1),
            ("target_limit", guard.MAX_LIMIT + 1),
            ("window_seconds", 0),
            ("window_seconds", guard.MAX_WINDOW_SECONDS + 1),
        ]:
            with self.subTest(name=name, value=value), self.assertRaises(ValueError):
                Guard({"run-a": {"api"}}, **{**ok, name: value})
        with self.assertRaises(ValueError):
            Guard({"run-a": {"api"}}, **ok, clock=123)

    def test_scopes_are_copied_at_construction(self):
        scopes = {"run-a": {"api"}}
        g = Guard(scopes, run_limit=5, target_limit=5, window_seconds=60)
        scopes["run-a"].add("cdn")
        scopes["run-b"] = {"api"}
        self.assertEqual(g.admit("run-a", "cdn"), FORBIDDEN)
        self.assertEqual(g.admit("run-b", "api"), FORBIDDEN)


class ScopeTests(unittest.TestCase):
    def test_unknown_or_out_of_scope_is_forbidden_without_consuming_budget(self):
        g, _ = make(run_limit=1)
        for run, target in [
            ("run-x", "api"),
            ("run-a", "other"),
            ("run-b", "cdn"),  # known target, outside run-b's scope
            ("run-a", "API"),
            (None, "api"),
            ("run-a", ["api"]),
        ]:
            with self.subTest(run=run, target=target):
                self.assertEqual(g.admit(run, target), FORBIDDEN)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_control_calls_reject_unknown_labels(self):
        g, _ = make()
        for call in (
            lambda: g.pause("run-x"),
            lambda: g.resume("run-x"),
            lambda: g.clear_hold("other"),
            lambda: g.observe("other", 429),
            lambda: g.observe("api", True),
            lambda: g.observe("api", 99),
            lambda: g.observe("api", "429"),
        ):
            with self.assertRaises(ValueError):
                call()


class BudgetTests(unittest.TestCase):
    def test_run_budget_rolls_at_exact_window_boundary(self):
        g, clock = make(run_limit=2, window=60)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)
        clock.advance(10)
        self.assertEqual(g.admit("run-a", "cdn"), ALLOW)
        self.assertEqual(g.admit("run-a", "api"), OVER_LIMIT)
        clock.advance(49.999)  # first admission is 59.999s old: still counted
        self.assertEqual(g.admit("run-a", "api"), OVER_LIMIT)
        clock.advance(0.001)  # exactly 60s old: expired
        self.assertEqual(g.admit("run-a", "api"), ALLOW)
        self.assertEqual(g.admit("run-a", "api"), OVER_LIMIT)

    def test_target_budget_is_shared_across_runs(self):
        g, clock = make(run_limit=10, target_limit=3)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)
        self.assertEqual(g.admit("run-b", "api"), ALLOW)
        self.assertEqual(g.admit("run-b", "api"), ALLOW)
        self.assertEqual(g.admit("run-a", "api"), OVER_LIMIT)
        self.assertEqual(g.admit("run-b", "api"), OVER_LIMIT)
        self.assertEqual(g.admit("run-a", "cdn"), ALLOW)  # other target unaffected

    def test_rejection_consumes_neither_budget(self):
        # run-b exhausts the api target; run-a's api rejections must not eat
        # run-a's own run budget, so run-a can still reach cdn up to its limit.
        g, _ = make(run_limit=2, target_limit=1)
        self.assertEqual(g.admit("run-b", "api"), ALLOW)
        for _ in range(5):
            self.assertEqual(g.admit("run-a", "api"), OVER_LIMIT)
        self.assertEqual(g.admit("run-a", "cdn"), ALLOW)
        self.assertEqual(g.admit("run-a", "cdn"), OVER_LIMIT)  # target cdn limit 1
        g2, _ = make(run_limit=1, target_limit=1)
        self.assertEqual(g2.admit("run-a", "cdn"), ALLOW)
        self.assertEqual(g2.admit("run-a", "api"), OVER_LIMIT)  # run limit
        self.assertEqual(g2.admit("run-b", "api"), ALLOW)
        self.assertEqual(g2.admit("run-b", "api"), OVER_LIMIT)  # run-b's own limit

    def test_backward_clock_step_does_not_reopen_budget(self):
        g, clock = make(run_limit=1, window=60)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)
        clock.advance(59)
        self.assertEqual(g.admit("run-a", "api"), OVER_LIMIT)
        clock.advance(-1000)
        self.assertEqual(g.admit("run-a", "api"), OVER_LIMIT)
        clock.advance(1002)  # 61s past the admission on the guard's clock
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_non_finite_clock_fails_closed(self):
        clock = FakeClock(float("nan"))
        g = Guard({"run-a": {"api"}}, run_limit=1, target_limit=1, window_seconds=1, clock=clock)
        with self.assertRaises(RuntimeError):
            g.admit("run-a", "api")

    def test_state_stays_bounded_under_sustained_traffic(self):
        g, clock = make(run_limit=5, target_limit=5, window=10)
        for _ in range(2000):
            g.admit("run-a", "api")
            clock.advance(0.5)
        self.assertLessEqual(len(g._run_log["run-a"]), 5)
        self.assertLessEqual(len(g._target_log["api"]), 5)


class HoldTests(unittest.TestCase):
    def test_retry_after_is_honored_at_minimum(self):
        g, clock = make()
        g.observe("api", 429, "30")
        self.assertEqual(g.admit("run-a", "api"), HELD)
        self.assertEqual(g.admit("run-b", "api"), HELD)  # shared across runs
        self.assertEqual(g.admit("run-a", "cdn"), ALLOW)
        clock.advance(29.999)
        self.assertEqual(g.admit("run-a", "api"), HELD)
        clock.advance(0.001)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_503_holds_and_held_requests_consume_no_budget(self):
        g, clock = make(run_limit=1)
        g.observe("api", 503, " 5 ")
        for _ in range(3):
            self.assertEqual(g.admit("run-b", "api"), HELD)
        clock.advance(5)
        self.assertEqual(g.admit("run-b", "api"), ALLOW)

    def test_zero_delay_still_imposes_minimum_hold(self):
        g, clock = make()
        g.observe("api", 429, "0")
        self.assertEqual(g.admit("run-a", "api"), HELD)
        clock.advance(guard.MIN_HOLD_SECONDS)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_shorter_later_delay_does_not_shorten_hold(self):
        g, clock = make()
        g.observe("api", 429, "120")
        clock.advance(1)
        g.observe("api", 429, "1")
        g.observe("api", 200)
        g.observe("api", 204)
        clock.advance(100)
        self.assertEqual(g.admit("run-a", "api"), HELD)
        clock.advance(19)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_longer_later_delay_extends_hold(self):
        g, clock = make()
        g.observe("api", 429, "10")
        clock.advance(5)
        g.observe("api", 503, "60")
        clock.advance(30)
        self.assertEqual(g.admit("run-a", "api"), HELD)
        clock.advance(30)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_missing_or_invalid_delay_requires_explicit_release(self):
        invalid = [
            None, "", " ", "-1", "+5", "1.5", "1e3", "5s", "0x10",
            "\u0665",  # Arabic-Indic digit five: not ASCII delta-seconds
            "Wed, 21 Oct 2026 07:28:00 GMT",  # HTTP-date needs wall clock: manual
            "9" * (guard.MAX_RETRY_AFTER_DIGITS + 1),
        ]
        for value in invalid:
            with self.subTest(retry_after=value):
                g, clock = make()
                g.observe("api", 429, value)
                clock.advance(guard.MAX_WINDOW_SECONDS * 10)
                self.assertEqual(g.admit("run-a", "api"), HELD)
                g.observe("api", 200)  # success does not release
                self.assertEqual(g.admit("run-a", "api"), HELD)
                g.clear_hold("api")
                self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_clear_hold_cannot_shorten_valid_timed_hold(self):
        g, clock = make()
        g.observe("api", 429, "60")
        g.observe("api", 503)  # manual on top of the timed hold
        g.clear_hold("api")
        self.assertEqual(g.admit("run-a", "api"), HELD)
        clock.advance(59)
        g.clear_hold("api")
        self.assertEqual(g.admit("run-a", "api"), HELD)
        clock.advance(1)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_clear_releases_manual_hold_only_after_timed_part_expires(self):
        g, clock = make()
        g.observe("api", 503)
        g.observe("api", 429, "10")
        clock.advance(20)
        self.assertEqual(g.admit("run-a", "api"), HELD)  # manual part remains
        g.clear_hold("api")
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_backward_clock_step_does_not_shorten_hold(self):
        g, clock = make()
        self.assertEqual(g.admit("run-a", "cdn"), ALLOW)  # guard has seen t=1000
        clock.advance(-500)
        g.observe("api", 429, "30")  # measured from t=1000, not the stepped-back t=500
        clock.advance(501)
        self.assertEqual(g.admit("run-a", "api"), HELD)
        clock.advance(29)
        self.assertEqual(g.admit("run-a", "api"), ALLOW)

    def test_non_hold_statuses_leave_target_open(self):
        g, _ = make()
        for status in (200, 301, 400, 404, 500, 502, 504):
            g.observe("api", status, "600")
        self.assertEqual(g.admit("run-a", "api"), ALLOW)


class PauseTests(unittest.TestCase):
    def test_pause_is_independent_of_holds_and_budgets(self):
        g, clock = make(run_limit=1)
        g.pause("run-a")
        self.assertEqual(g.admit("run-a", "cdn"), HELD)
        self.assertEqual(g.admit("run-b", "api"), ALLOW)  # other runs unaffected
        g.clear_hold("cdn")  # releasing a target does not resume a run
        self.assertEqual(g.admit("run-a", "cdn"), HELD)
        clock.advance(3600)
        self.assertEqual(g.admit("run-a", "cdn"), HELD)
        g.resume("run-a")
        self.assertEqual(g.admit("run-a", "cdn"), ALLOW)  # pause consumed no budget

    def test_resume_does_not_bypass_target_hold(self):
        g, _ = make()
        g.observe("api", 429)
        g.pause("run-a")
        g.resume("run-a")
        self.assertEqual(g.admit("run-a", "api"), HELD)


class ConcurrencyTests(unittest.TestCase):
    def run_threads(self, count, fn):
        barrier = threading.Barrier(count)
        results = [None] * count

        def worker(i):
            barrier.wait()
            results[i] = fn(i)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(count)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
            self.assertFalse(t.is_alive())
        return results

    def test_concurrent_admits_never_exceed_shared_target_budget(self):
        g, _ = make(run_limit=1000, target_limit=37)
        runs = ("run-a", "run-b")
        results = self.run_threads(64, lambda i: [g.admit(runs[i % 2], "api") for _ in range(20)])
        flat = [s for r in results for s in r]
        self.assertEqual(flat.count(ALLOW), 37)
        self.assertEqual(flat.count(OVER_LIMIT), 64 * 20 - 37)

    def test_concurrent_admits_never_exceed_run_budget_across_targets(self):
        g, _ = make(run_limit=25, target_limit=1000)
        targets = ("api", "cdn")
        results = self.run_threads(32, lambda i: [g.admit("run-a", targets[i % 2]) for _ in range(10)])
        flat = [s for r in results for s in r]
        self.assertEqual(flat.count(ALLOW), 25)
        self.assertEqual(len(g._run_log["run-a"]), 25)
        self.assertEqual(len(g._target_log["api"]) + len(g._target_log["cdn"]), 25)

    def test_hold_observed_concurrently_with_admits_is_not_lost(self):
        g, _ = make(run_limit=10_000, target_limit=10_000)

        def work(i):
            if i == 0:
                g.observe("api", 429, "60")
                return []
            return [g.admit("run-b", "api") for _ in range(50)]

        self.run_threads(16, work)
        self.assertEqual(g.admit("run-a", "api"), HELD)


if __name__ == "__main__":
    unittest.main()
