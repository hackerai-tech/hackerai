const JSDOMEnvironment = require("jest-environment-jsdom").TestEnvironment;

const HIDDEN_IMMEDIATE_APIS = ["setImmediate", "clearImmediate"];

/**
 * JSDOM omits Node's `setImmediate` from its window global, so
 * `@sinonjs/fake-timers` falls back to native `setTimeout(fn, 0)` between
 * ticks in `advanceTimersByTimeAsync` / `runAllTimersAsync`. On Windows
 * (15.6 ms timer tick) and busy CI runners, a few hundred simulated intervals
 * spend several wall-clock seconds and time out 5 s tests.
 *
 * Exposing Node's `setImmediate` / `clearImmediate` ONLY while
 * `ModernFakeTimers` captures its internal async tick scheduler (and keeping
 * them absent from `this.global` during both real and fake timers) gives fake
 * timers fast `setImmediate` flushing without changing JSDOM globals or
 * React's scheduler behavior.
 */
class FastTimersJSDOMEnvironment extends JSDOMEnvironment {
  constructor(config, context) {
    super(config, context);
    if (
      typeof this.global.setImmediate === "undefined" &&
      this.fakeTimersModern
    ) {
      const ModernFakeTimers = this.fakeTimersModern.constructor;
      this.fakeTimersModern.dispose();
      this.global.setImmediate = setImmediate;
      this.global.clearImmediate = clearImmediate;
      try {
        this.fakeTimersModern = new ModernFakeTimers({
          config: config.projectConfig,
          global: this.global,
        });
      } finally {
        delete this.global.setImmediate;
        delete this.global.clearImmediate;
      }

      const projectDoNotFake = Array.isArray(
        config.projectConfig?.fakeTimers?.doNotFake,
      )
        ? config.projectConfig.fakeTimers.doNotFake
        : [];
      const originalUseFakeTimers = this.fakeTimersModern.useFakeTimers.bind(
        this.fakeTimersModern,
      );
      this.fakeTimersModern.useFakeTimers = (fakeTimersConfig) => {
        const baseDoNotFake = Array.isArray(fakeTimersConfig?.doNotFake)
          ? fakeTimersConfig.doNotFake
          : projectDoNotFake;
        const doNotFake = [
          ...new Set([...HIDDEN_IMMEDIATE_APIS, ...baseDoNotFake]),
        ];
        return originalUseFakeTimers({
          ...fakeTimersConfig,
          doNotFake,
        });
      };
    }
  }
}

module.exports = FastTimersJSDOMEnvironment;
module.exports.TestEnvironment = FastTimersJSDOMEnvironment;
