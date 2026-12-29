import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildPosixCurlUploadCommand,
  wrapDesktopPosixUpload,
  getUploadFailureDiagnostics,
} from "../sandbox-upload-diagnostics";

const run = promisify(execFile);
const posixDescribe = process.platform === "win32" ? describe.skip : describe;

posixDescribe("bounded storage rejection diagnostics through real curl", () => {
  let directory: string;
  let source: string;
  let endpoint: string;
  let requests: Buffer[];
  let status: number;
  let body: string;
  let server: ReturnType<typeof createServer>;
  let holdResponse: boolean;
  /** Redirect statuses returned, in order, before the final response. */
  let redirects: number[];
  let requestReceived: (() => void) | undefined;
  const payload = "quoted ' and literal \\ path; UTF-8 λ\n";

  beforeEach(async () => {
    directory = await mkdtemp(
      path.join(os.tmpdir(), "hackerai-upload-diagnostic-"),
    );
    source = path.join(directory, "report 'literal\\name.txt");
    await writeFile(source, payload);
    requests = [];
    status = 200;
    body = "";
    holdResponse = false;
    redirects = [];
    requestReceived = undefined;
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(Buffer.concat(chunks));
      const redirect = redirects.shift();
      if (redirect !== undefined) {
        res.writeHead(redirect, { Location: "/PRIVATE-target?PRIVATE=1" });
        res.end("PRIVATE redirect body");
        return;
      }
      res.writeHead(status, { "Content-Type": "application/xml" });
      if (holdResponse) res.write(body);
      else res.end(body);
      requestReceived?.();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/upload`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  });

  async function upload(
    tempDirectory = directory,
    file = source,
    options: {
      path?: string;
      prefix?: string;
      desktopShell?: string;
      signedContentLength?: number;
      reportDesktopHttp?: boolean;
      desktopWindowsBash?: boolean;
    } = {},
  ) {
    const program = buildPosixCurlUploadCommand(file, endpoint, "text/plain", {
      signedContentLength: options.signedContentLength,
      reportDesktopHttp: options.reportDesktopHttp,
      desktopWindowsBash: options.desktopWindowsBash,
    });
    return run(
      options.desktopShell ?? "/bin/bash",
      [
        "-c",
        (options.prefix ?? "") +
          (options.desktopShell ? wrapDesktopPosixUpload(program) : program),
      ],
      {
        env: { PATH: options.path ?? "/usr/bin:/bin", TMPDIR: tempDirectory },
        timeout: 5000,
      },
    ).then(
      (result) => ({ ...result, code: 0 }),
      (error: { stdout: string; stderr: string; code: number }) => error,
    );
  }

  // Always exercise the quoting boundary. Run fish directly where available.
  const fish = [
    "/usr/bin/fish",
    "/opt/homebrew/bin/fish",
    "/usr/local/bin/fish",
  ].find((p) => existsSync(p));
  describe.each(fish ? ["/bin/bash", fish] : ["/bin/bash"])(
    "Desktop via %s",
    (desktopShell) => {
      it.each([200, 403])(
        "keeps upload arguments literal and propagates HTTP %i",
        async (code) => {
          status = code;
          body =
            "<Error><Code>AccessDenied</Code><Message>PRIVATE</Message></Error>";
          const file = path.join(
            directory,
            "a'\\\\b $(echo expanded) `echo nope` $HOME.txt",
          );
          await writeFile(file, payload);
          const result = await upload(directory, file, {
            desktopShell,
            reportDesktopHttp: true,
          });
          expect(requests).toEqual([Buffer.from(payload)]);
          expect(result.code).toBe(code === 200 ? 0 : 22);
          expect(result.stdout).toBe(
            code === 200 ? "__HACKERAI_PUT__:200:1:0\n" : "",
          );
          expect(result.stderr).not.toContain("PRIVATE");
          if (code === 403)
            expect(result.stderr).toContain(
              "__HACKERAI_UPLOAD_STORAGE_CODE__:AccessDenied",
            );
        },
      );
    },
  );

  it.each([
    [200, "200:1:0"],
    [201, "other_2xx"],
    [302, "3xx"],
  ] as const)(
    "reports bounded Desktop response evidence for %i",
    async (code, label) => {
      status = code;
      body = "PRIVATE response with 403";
      const result = await upload(directory, source, {
        reportDesktopHttp: true,
      });
      expect(result).toMatchObject({
        code: 0,
        stdout: `__HACKERAI_PUT__:${label}\n`,
        stderr: "",
      });
      expect(requests).toEqual([Buffer.from(payload)]);
      expect(await readdir(directory)).toEqual([path.basename(source)]);
    },
  );

  it.each([
    ["", "0"],
    ["PRIVATE".repeat(5000), "1"],
  ])(
    "reports captured response bytes for a Desktop 200 (case %#)",
    async (response, bit) => {
      body = response;
      const result = await upload(directory, source, {
        reportDesktopHttp: true,
      });
      expect(result).toMatchObject({
        code: 0,
        stdout: `__HACKERAI_PUT__:200:${bit}:0\n`,
        stderr: "",
      });
      expect(requests).toEqual([Buffer.from(payload)]);
      expect(await readdir(directory)).toEqual([path.basename(source)]);
    },
  );

  it.each([
    ["one 302", [302], "", "0"],
    ["one 307", [307], "PRIVATE body", "1"],
    ["a two-digit chain", Array<number>(12).fill(307), "", "0"],
  ])(
    "reports only that a Desktop 200 followed a redirect after %s",
    async (_case, chain, response, bit) => {
      redirects = [...chain];
      body = response;
      const result = await upload(directory, source, {
        reportDesktopHttp: true,
      });
      // One bit: no count, Location or body from either response.
      expect(result).toMatchObject({
        code: 0,
        stdout: `__HACKERAI_PUT__:200:${bit}:1\n`,
        stderr: "",
      });
      expect(requests).toHaveLength(chain.length + 1);
      expect(requests[0]).toEqual(Buffer.from(payload));
      expect(await readdir(directory)).toEqual([path.basename(source)]);
    },
  );

  it.each([
    [201, "__HACKERAI_PUT__:other_2xx\n"],
    [302, "__HACKERAI_PUT__:3xx\n"],
  ])(
    "leaves a redirected Desktop %i without redirect evidence",
    async (code, stdout) => {
      redirects = [307];
      status = code;
      expect(
        await upload(directory, source, { reportDesktopHttp: true }),
      ).toMatchObject({ code: 0, stdout, stderr: "" });
      expect(requests).toHaveLength(2);
    },
  );

  it.each([
    [403, []],
    [403, [307]],
    [404, []],
    [500, []],
    [503, [307]],
  ])(
    "keeps the Desktop HTTP %i rejection unchanged after redirects %j",
    async (code, chain) => {
      status = code;
      body = "<Error><Code>AccessDenied</Code>PRIVATE</Error>";
      redirects = [...chain];
      const plain = await upload();
      redirects = [...chain];
      const reported = await upload(directory, source, {
        reportDesktopHttp: true,
      });
      expect(reported).toMatchObject({
        code: 22,
        stdout: "",
        stderr: plain.stderr,
      });
      expect(plain.code).toBe(22);
      expect(
        getUploadFailureDiagnostics(endpoint, reported.stderr),
      ).toMatchObject({
        upload_reported_http_status: code,
        upload_reported_storage_code: "AccessDenied",
      });
      expect(reported.stderr).not.toContain("PRIVATE");
      expect(requests).toHaveLength(2 * (chain.length + 1));
    },
  );

  it.each(["200", "200:", "200:-1", "200:01", "200:100", "200:x", "200:1:0"])(
    "keeps the legacy Desktop marker for curl write-out %j",
    async (writeOut) => {
      const bin = path.join(directory, "bin");
      await mkdir(bin);
      // A curl without a usable redirect count, after a real transfer.
      await writeFile(
        path.join(bin, "curl"),
        `#!/bin/sh\n/usr/bin/curl "$@" >/dev/null || exit $?\nprintf '%s' '${writeOut}'\n`,
        { mode: 0o700 },
      );
      const result = await upload(directory, source, {
        path: `${bin}:/usr/bin:/bin`,
        reportDesktopHttp: true,
      });
      expect(result).toMatchObject({
        code: 0,
        stdout: "__HACKERAI_PUT__:200:0\n",
        stderr: "",
      });
      expect(requests).toEqual([Buffer.from(payload)]);
    },
  );

  it("keeps redirect evidence out of uploads that did not request it", async () => {
    redirects = [307];
    expect(await upload()).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(requests).toHaveLength(2);
    expect(
      buildPosixCurlUploadCommand(source, endpoint, "text/plain"),
    ).not.toMatch(/num_redirects|redirect_evidence/);
  });

  it("keeps a rejected Desktop PUT out of the delivered response marker", async () => {
    status = 403;
    body = "<Code>AccessDenied</Code>PRIVATE";
    const result = await upload(directory, source, { reportDesktopHttp: true });
    expect(result).toMatchObject({ code: 22, stdout: "" });
    expect(result.stderr).toContain("AccessDenied");
    expect(result.stderr).not.toContain("PRIVATE");
    expect(requests).toEqual([Buffer.from(payload)]);
  });

  it("does not create response storage when cleanup is unavailable", async () => {
    const bin = path.join(directory, "bin");
    await mkdir(bin);
    for (const tool of ["curl", "mktemp", "head", "sed", "cat"]) {
      const { stdout } = await run("/bin/sh", ["-c", `command -v ${tool}`], {
        env: { PATH: "/usr/bin:/bin" },
      });
      await symlink(stdout.trim(), path.join(bin, tool));
    }
    status = 403;
    body = "<Code>AccessDenied</Code><Message>PRIVATE</Message>";
    const result = await upload(directory, source, { path: bin });
    expect(result.code).toBe(22);
    expect(result.stderr).not.toMatch(/PRIVATE|command not found/);
    expect(getUploadFailureDiagnostics(endpoint, result.stderr)).toMatchObject({
      upload_reported_http_status: 403,
      upload_storage_diagnostic_present: false,
    });
    expect((await readdir(directory)).sort()).toEqual(
      ["bin", path.basename(source)].sort(),
    );
    expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
  });

  it.each([
    ["SignatureDoesNotMatch", "SignatureDoesNotMatch"],
    ["AccessDenied", "AccessDenied"],
    ["ExpiredToken", "ExpiredToken"],
    ["private-unrecognized-code", null],
  ] as const)(
    "retains only the allowlisted code for %s",
    async (code, expected) => {
      status = 403;
      body = `<Error><Code>${code}</Code><Message>PRIVATE response body</Message><CanonicalRequest>PRIVATE signing material</CanonicalRequest></Error>`;
      const result = await upload();
      expect(result.code).toBe(22);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toMatch(
        /PRIVATE|CanonicalRequest|private-unrecognized-code/,
      );
      expect(
        getUploadFailureDiagnostics(
          endpoint,
          new Error(`Failed to upload file: ${result.stderr}`),
        ),
      ).toMatchObject({
        upload_reported_http_status: 403,
        upload_reported_storage_code: expected,
        upload_storage_diagnostic_present: true,
      });
      expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
      expect(await readdir(directory)).toEqual([path.basename(source)]);
      expect(await readFile(source, "utf8")).toBe(payload);
    },
  );

  it.each([
    ["content-length:12345", "match", undefined],
    ["content-length:12346", "mismatch", "larger"],
    ["content-length:9999", "mismatch", "smaller"],
    ["content-length:12345\ncontent-length:12346", undefined, undefined],
    ["", undefined, undefined],
  ] as const)(
    "reports only the bounded canonical length comparison for %j",
    async (canonicalHeader, expected, direction) => {
      status = 403;
      body = `<Error><Code>SignatureDoesNotMatch</Code><CanonicalRequest>PUT
/PRIVATE-KEY
PRIVATE-QUERY
${canonicalHeader}
host:localhost
</CanonicalRequest>
content-length:99999
</Error>`;
      const result = await upload(directory, source, {
        signedContentLength: 12345,
      });
      expect(result.code).toBe(22);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toMatch(
        /PRIVATE|CanonicalRequest|12345|12346|9999/,
      );
      const diagnostics = getUploadFailureDiagnostics(endpoint, result.stderr);
      expect(diagnostics.upload_canonical_length_check).toBe(expected);
      expect(diagnostics.upload_canonical_length_direction).toBe(direction);
    },
  );

  it("keeps non-storage proxy responses private and leaves their cause unknown", async () => {
    status = 403;
    body = "<html>PRIVATE proxy rejection</html>";
    const result = await upload();
    expect(result.code).toBe(22);
    expect(result.stderr).not.toContain("PRIVATE");
    expect(getUploadFailureDiagnostics(endpoint, result.stderr)).toMatchObject({
      upload_reported_http_status: 403,
      upload_reported_storage_code: null,
      upload_storage_diagnostic_present: true,
    });
  });

  it.each([200, 403])(
    "bounds response storage without changing HTTP %s under a file-size limit",
    async (httpStatus) => {
      status = httpStatus;
      body = "PRIVATE".repeat(20000) + "<Code>AccessDenied</Code>";
      // A complete response file would exceed this process's file-size limit.
      const result = await upload(directory, source, {
        prefix: "ulimit -f 16; ",
      });
      expect(result.code).toBe(httpStatus === 403 ? 22 : 0);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toMatch(/PRIVATE|AccessDenied/);
      expect(
        getUploadFailureDiagnostics(endpoint, result.stderr),
      ).toMatchObject({
        upload_reported_storage_code: null,
        upload_storage_diagnostic_present: httpStatus === 403,
      });
      expect(await readdir(directory)).toEqual([path.basename(source)]);
    },
  );

  it.each([false, true])(
    "preserves exact successful upload bytes with diagnostic setup unavailable=%s",
    async (unavailable) => {
      body = "PRIVATE success response";
      const result = await upload(
        unavailable ? path.join(directory, "missing") : directory,
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
      expect(await readdir(directory)).toEqual([path.basename(source)]);
    },
  );

  it.each([200, 403])(
    "preserves HTTP %s when the diagnostic sink fails under inherited errexit",
    async (httpStatus) => {
      status = httpStatus;
      body = "PRIVATE".repeat(20000);
      const result = await upload(directory, source, {
        prefix: "set -e -o posix; ulimit -f 0; ",
      });
      expect(result.code).toBe(httpStatus === 403 ? 22 : 0);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("PRIVATE");
      expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
      expect(await readdir(directory)).toEqual([path.basename(source)]);
    },
  );

  it("keeps legacy Windows curl uploads when fail-with-body is unavailable", async () => {
    status = 403;
    body = "<Code>AccessDenied</Code><Message>PRIVATE</Message>";
    const result = await upload(directory, source, {
      prefix: `uname() { printf 'MINGW64_NT-10.0\\n'; }
curl() { if [ "$1" = '--help' ]; then return 0; fi; command curl "$@"; }
`,
    });
    expect(result.code).toBe(22);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("PRIVATE");
    expect(getUploadFailureDiagnostics(endpoint, result.stderr)).toMatchObject({
      upload_reported_http_status: 403,
      upload_storage_diagnostic_present: false,
    });
    expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
    expect(await readdir(directory)).toEqual([path.basename(source)]);
  });

  it("preserves curl's local read failure and cleans up diagnostics", async () => {
    const result = await upload(directory, path.join(directory, "absent"));
    expect(result.code).toBe(26);
    expect(
      getUploadFailureDiagnostics(endpoint, result.stderr)
        .upload_reported_http_status,
    ).toBeNull();
    expect(await readdir(directory)).toEqual([path.basename(source)]);
  });

  it.each([200, 403])(
    "preserves uploads with confined Snap curl (HTTP %s) without a response file",
    async (httpStatus) => {
      const bin = path.join(directory, "snap", "bin");
      await mkdir(bin, { recursive: true });
      // Model a curl that cannot write the shell's response path. This is a
      // boundary fixture, not a real Snap installation on this POSIX host.
      await writeFile(
        path.join(bin, "curl"),
        '#!/bin/sh\nprevious=""\nfor arg in "$@"; do\n  if [ "$previous" = "-o" ] && [ "$arg" != "/dev/null" ]; then exit 23; fi\n  previous="$arg"\ndone\nexec /usr/bin/curl "$@"\n',
        { mode: 0o700 },
      );
      status = httpStatus;
      body = "<Response>PRIVATE storage body</Response>";
      const before = (await readdir(directory)).sort();
      const result = await upload(directory, source, {
        path: `${bin}:/usr/bin:/bin`,
      });
      expect(result.code).toBe(httpStatus === 403 ? 22 : 0);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("PRIVATE");
      expect(
        getUploadFailureDiagnostics(endpoint, result.stderr),
      ).toMatchObject({
        upload_reported_http_status: httpStatus === 403 ? 403 : null,
        upload_storage_diagnostic_present: false,
      });
      expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
      expect((await readdir(directory)).sort()).toEqual(before);
    },
  );

  it.each([200, 403])(
    "preserves HTTP %s in Windows POSIX shells whose curl cannot open shell descriptors",
    async (httpStatus) => {
      const bin = path.join(directory, "bin");
      await mkdir(bin);
      // Native Windows curl can use standard streams but cannot open MSYS
      // /dev/fd paths. Model that boundary; this is not a Windows native test.
      await writeFile(
        path.join(bin, "curl"),
        '#!/bin/sh\nprevious=""\nfor arg in "$@"; do\n  if [ "$previous" = "-o" ] && [ "$arg" = "/dev/fd/4" ]; then exit 23; fi\n  previous="$arg"\ndone\nexec /usr/bin/curl "$@"\n',
        { mode: 0o700 },
      );
      await writeFile(
        path.join(bin, "uname"),
        '#!/bin/sh\nprintf "MINGW64_NT-10.0\\n"\n',
        { mode: 0o700 },
      );
      status = httpStatus;
      body =
        "<Error><Code>AccessDenied</Code><Message>PRIVATE body</Message></Error>";
      const before = (await readdir(directory)).sort();
      const result = await upload(directory, source, {
        path: `${bin}:/usr/bin:/bin`,
      });
      expect(result.code).toBe(httpStatus === 403 ? 22 : 0);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("PRIVATE");
      expect(
        getUploadFailureDiagnostics(endpoint, result.stderr),
      ).toMatchObject({
        upload_reported_http_status: httpStatus === 403 ? 403 : null,
        upload_reported_storage_code:
          httpStatus === 403 ? "AccessDenied" : null,
        upload_storage_diagnostic_present: httpStatus === 403,
      });
      expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
      expect((await readdir(directory)).sort()).toEqual(before);
    },
  );

  describe("non-ASCII Windows drive paths through Git Bash", () => {
    const name = "C:/測 試's $(touch expanded) `touch expanded` $HOME.txt";
    let bin: string;
    let calls: string;

    // Model Git Bash curl, which cannot open these names itself. "C:" is a
    // plain directory here; the Windows suite covers the real shell and curl.
    beforeEach(async () => {
      bin = path.join(directory, "bin");
      calls = path.join(directory, "calls");
      await mkdir(bin);
      await mkdir(path.join(directory, "C:"));
      await writeFile(
        path.join(bin, "curl"),
        `#!/bin/sh
if [ "$1" = --help ]; then
  cat >/dev/null
  [ -n "$LEGACY_CURL" ] || echo --fail-with-body
  exit 0
fi
echo put >> '${calls}'
for arg in "$@"; do
  case "$arg" in @[A-Za-z]:*) echo "curl: cannot open $arg" >&2; exit 26 ;; esac
done
exec /usr/bin/curl "$@"
`,
        { mode: 0o700 },
      );
      await writeFile(
        path.join(bin, "uname"),
        '#!/bin/sh\nprintf "MINGW64_NT-10.0\\n"\n',
        { mode: 0o700 },
      );
    });

    const uploadDrivePath = (
      file: string,
      {
        prefix = "",
        tempDirectory = directory,
        desktopWindowsBash = true,
      } = {},
    ) =>
      upload(tempDirectory, file, {
        path: `${bin}:/usr/bin:/bin`,
        prefix: `cd '${directory}'; exec </dev/null; ${prefix}`,
        desktopWindowsBash,
      });

    it.each([
      ["current curl", 200, "", false],
      ["current curl", 403, "", false],
      ["curl without fail-with-body", 200, "export LEGACY_CURL=1; ", false],
      ["curl without fail-with-body", 403, "export LEGACY_CURL=1; ", false],
      ["no response storage", 200, "", true],
      ["no response storage", 403, "", true],
      ["a strict POSIX-mode shell", 200, "set -e -o posix; ", false],
    ] as const)(
      "sends one exact PUT with %s (HTTP %s)",
      async (_case, httpStatus, prefix, noStorage) => {
        const bytes = Buffer.from([0, 13, 10, 26, 255, 10, 0]);
        await writeFile(path.join(directory, name), bytes);
        status = httpStatus;
        body = "<Code>AccessDenied</Code>PRIVATE";
        const result = await uploadDrivePath(name, {
          prefix,
          ...(noStorage && { tempDirectory: path.join(directory, "missing") }),
        });
        expect(result.code).toBe(httpStatus === 403 ? 22 : 0);
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain("PRIVATE");
        expect(requests).toEqual([bytes]);
        expect(await readFile(calls, "utf8")).toBe("put\n");
        expect((await readdir(directory)).sort()).toEqual(
          ["C:", "bin", "calls", path.basename(source)].sort(),
        );
      },
    );

    it.each([
      ["missing file", "", async () => {}],
      ["missing file in POSIX mode", "set -e -o posix; ", async () => {}],
      ["directory", "", (target: string) => mkdir(target)],
    ] as const)(
      "fails with 26 before any PUT for a %s",
      async (_case, prefix, prepare) => {
        await prepare(path.join(directory, name));
        const result = await uploadDrivePath(name, { prefix });
        expect(result).toMatchObject({
          code: 26,
          stdout: "",
          stderr: "Failed to open upload file\n",
        });
        expect(requests).toEqual([]);
        expect(existsSync(calls)).toBe(false);
      },
    );

    // Root can read mode-000 files, so it cannot exercise this open failure.
    const unprivilegedTest = process.getuid?.() === 0 ? it.skip : it;
    unprivilegedTest(
      "reports an unreadable regular file in POSIX mode before invoking curl",
      async () => {
        await writeFile(path.join(directory, name), payload, { mode: 0o000 });
        const result = await uploadDrivePath(name, {
          prefix: "set -e -o posix; ",
        });
        expect(result).toMatchObject({
          code: 26,
          stdout: "",
          stderr: "Failed to open upload file\n",
        });
        expect(requests).toEqual([]);
        expect(existsSync(calls)).toBe(false);
      },
    );

    it.each([
      ["an ASCII drive path", "C:/report.txt", true],
      ["an NTFS stream", "C:/測試.txt:stream", true],
      ["a shell other than Desktop Git Bash", name, false],
    ])("leaves opening %s to curl", async (_case, file, desktopWindowsBash) => {
      await writeFile(path.join(directory, file), payload);
      const result = await uploadDrivePath(file, { desktopWindowsBash });
      expect(result.code).toBe(26);
      expect(result.stderr).toContain(`cannot open @${file}`);
      expect(requests).toEqual([]);
    });
  });

  it.each([200, 403])(
    "preserves HTTP %s when the OS rejects diagnostic file writes",
    async (httpStatus) => {
      // RLIMIT_FSIZE also applies to privileged users, unlike chmod-based
      // write denial. Empty mktemp files can be created but cannot grow.
      const before = (await readdir(directory)).sort();
      status = httpStatus;
      body =
        "<Error><Code>AccessDenied</Code><Message>PRIVATE body</Message></Error>";
      const result = await upload(directory, source, {
        prefix: "ulimit -f 0; ",
      });
      expect(result.code).toBe(httpStatus === 403 ? 22 : 0);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("PRIVATE");
      expect(
        getUploadFailureDiagnostics(endpoint, result.stderr),
      ).toMatchObject({
        upload_reported_http_status: httpStatus === 403 ? 403 : null,
        upload_reported_storage_code: null,
        upload_storage_diagnostic_present: httpStatus === 403,
      });
      expect(requests.map((bytes) => bytes.toString())).toEqual([payload]);
      expect((await readdir(directory)).sort()).toEqual(before);
    },
  );

  it("removes the private response file when the owned upload is cancelled", async () => {
    status = 403;
    body = "PRIVATE partial response";
    holdResponse = true;
    const received = new Promise<void>((resolve) => {
      requestReceived = resolve;
    });
    const child = spawn(
      "/bin/bash",
      ["-c", buildPosixCurlUploadCommand(source, endpoint, "text/plain")],
      {
        env: { PATH: "/usr/bin:/bin", TMPDIR: directory },
        detached: true,
        // Keep pipes open until the shell descendants finish their EXIT trap.
        // Ignored stdio lets the parent close before that cleanup completes.
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout.resume();
    child.stderr.resume();
    const closed = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    try {
      await Promise.race([
        received,
        closed.then(() => {
          throw new Error("Upload exited before the response");
        }),
      ]);
      expect(
        (await readdir(directory)).some((name) =>
          name.startsWith("hackerai-upload-response."),
        ),
      ).toBe(true);
      // Signal only this test-owned process group, matching command cancellation.
      process.kill(-child.pid!, "SIGTERM");
      await closed;
      expect(await readdir(directory)).toEqual([path.basename(source)]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        process.kill(-child.pid!, "SIGKILL");
        await closed;
      }
    }
  });
});
