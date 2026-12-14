import { isUserRateLimitKey } from "../key-cleanup";
import { reservePreparedCompactionOpportunity as reserve } from "../prepared-compaction";
import { createRedisClient } from "../redis";

jest.mock("../redis", () => ({ createRedisClient: jest.fn() }));

const client = jest.mocked(createRedisClient);
const set = jest.fn();
const attempt = (user = "user-a") =>
  reserve(user, new AbortController().signal);

beforeEach(() => {
  client
    .mockReset()
    .mockReturnValue({ set } as unknown as ReturnType<
      typeof createRedisClient
    >);
  set.mockReset();
});

afterEach(() => jest.useRealTimers());

it("uses one atomic daily slot across concurrent runs and isolates users", async () => {
  const keys = new Set<string>();
  set.mockImplementation(async (key, _value, options) => {
    if (options.nx && keys.has(key)) return null;
    keys.add(key);
    return "OK";
  });

  expect(await Promise.all([attempt(), attempt(), attempt("user-ab")])).toEqual(
    [true, false, true],
  );
  expect(await attempt()).toBe(false);
  const [key, , options] = set.mock.calls[0];
  expect(options).toEqual({ nx: true, ex: 86400 });
  expect(isUserRateLimitKey(key, "user-a")).toBe(true);
  expect(isUserRateLimitKey(key, "user-ab")).toBe(false);
  expect(isUserRateLimitKey(set.mock.calls[2][0], "user-a")).toBe(false);
});

it("skips missing or stopped callers before spending a slot", async () => {
  expect(await attempt("")).toBe(false);
  expect(await reserve("user-a", AbortSignal.abort())).toBe(false);
  expect(set).not.toHaveBeenCalled();
});

it("requires positive acknowledgement even if storage is unavailable or ambiguous", async () => {
  client.mockReturnValueOnce(null);
  expect(await attempt()).toBe(false);
  set
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce(true);
  expect(await attempt()).toBe(false);
  expect(await attempt()).toBe(false);
});

it.each(["timeout", "stop"])(
  "ignores a late success after %s",
  async (reason) => {
    jest.useFakeTimers();
    let ack!: (value: string) => void;
    set.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        ack = resolve;
      }),
    );
    const controller = new AbortController();
    const decision = reserve("user-a", controller.signal);
    if (reason === "stop") controller.abort();
    else jest.advanceTimersByTime(500);
    expect(await decision).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    ack("OK");
  },
);
