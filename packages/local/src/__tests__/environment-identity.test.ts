import {
  link,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getEnvironmentId } from "../environment-identity";

jest.mock("node:fs/promises", () => {
  const actual =
    jest.requireActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...actual,
    link: jest.fn(actual.link),
    open: jest.fn(actual.open),
  };
});

const actualFs =
  jest.requireActual<typeof import("node:fs/promises")>("node:fs/promises");

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "hackerai-identity-"));
});
afterEach(async () => {
  jest.mocked(open).mockImplementation(actualFs.open);
  jest.mocked(link).mockImplementation(actualFs.link);
  await rm(directory, { recursive: true, force: true });
});

it("keeps identity across concurrent runners and restarts", async () => {
  const ids = await Promise.all(
    Array.from({ length: 12 }, () => getEnvironmentId(directory)),
  );
  expect(new Set(ids).size).toBe(1);
  expect(await getEnvironmentId(directory)).toBe(ids[0]);
  expect(
    (await readFile(join(directory, "environment-id"), "utf8")).trim(),
  ).toBe(ids[0]);
  await writeFile(join(directory, "environment-id"), "");
  await expect(getEnvironmentId(directory)).rejects.toThrow(
    "Invalid local environment identity",
  );
});

it("publishes a new identity only after its bytes are on disk", async () => {
  const events: string[] = [];
  jest.mocked(open).mockImplementation(async (...args) => {
    const file = await actualFs.open(...args);
    const sync = file.sync.bind(file);
    file.sync = async () => {
      await sync();
      events.push(`synced ${(await readFile(args[0] as string)).byteLength}`);
    };
    return file;
  });
  jest.mocked(link).mockImplementation(async (...args) => {
    events.push("published");
    await actualFs.link(...args);
  });

  await getEnvironmentId(directory);

  expect(events).toEqual(["synced 37", "published"]);
});

it("publishes nothing when the identity cannot be stored", async () => {
  jest.mocked(open).mockImplementation(async (...args) => {
    const file = await actualFs.open(...args);
    file.sync = async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    };
    return file;
  });

  await expect(getEnvironmentId(directory)).rejects.toThrow("disk full");
  expect(await readdir(directory)).toEqual([]);
});
