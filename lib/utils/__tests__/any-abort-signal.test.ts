import { anyAbortSignal } from "../any-abort-signal";

// Safari before 17.4 has no AbortSignal.any.
describe("anyAbortSignal without native support", () => {
  const native = AbortSignal.any;
  beforeEach(() => {
    Object.defineProperty(AbortSignal, "any", {
      configurable: true,
      value: undefined,
    });
  });
  afterEach(() => {
    Object.defineProperty(AbortSignal, "any", {
      configurable: true,
      writable: true,
      value: native,
    });
  });

  it.each([0, 1])("aborts with the reason of input %i", (index) => {
    const inputs = [new AbortController(), new AbortController()];
    const combined = anyAbortSignal(inputs.map((input) => input.signal));
    expect(combined.aborted).toBe(false);

    const reason = new Error("Panel closed");
    inputs[index].abort(reason);
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe(reason);
  });

  it("starts aborted when an input already is", () => {
    const reason = new Error("Panel closed");
    const combined = anyAbortSignal([
      new AbortController().signal,
      AbortSignal.abort(reason),
    ]);
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe(reason);
  });
});
