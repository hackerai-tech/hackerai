const JSDOMEnvironment = require("jest-environment-jsdom").TestEnvironment;

/**
 * JSDOM omits Node's `setImmediate` from its window global, so
 * `@sinonjs/fake-timers` falls back to native `setTimeout(fn, 0)` between
 * ticks in `advanceTimersByTimeAsync` / `runAllTimersAsync`. On Windows
 * (15.6 ms timer tick) and busy CI runners, a few hundred simulated intervals
 * spend several wall-clock seconds and time out 5 s tests. Exposing Node's
 * `setImmediate` / `clearImmediate` before `ModernFakeTimers` captures the
 * native scheduler keeps microtask flushing semantics intact while dropping
 * multi-hundred-tick timer advances from seconds to milliseconds.
 */
class FastTimersJSDOMEnvironment extends JSDOMEnvironment {
  constructor(config, context) {
    super(config, context);
    if (typeof this.global.setImmediate === "undefined") {
      this.global.setImmediate = setImmediate;
      this.global.clearImmediate = clearImmediate;
      if (this.fakeTimersModern) {
        const ModernFakeTimers = this.fakeTimersModern.constructor;
        this.fakeTimersModern.dispose();
        this.fakeTimersModern = new ModernFakeTimers({
          config: config.projectConfig,
          global: this.global,
        });
      }
    }
  }
}

module.exports = FastTimersJSDOMEnvironment;
module.exports.TestEnvironment = FastTimersJSDOMEnvironment;
