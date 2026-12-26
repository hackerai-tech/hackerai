import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  buildShellSpawn,
  findGitBash,
  windowsSystemExecutable,
} from "@/packages/local/src/utils";
import {
  buildPosixCurlUploadCommand,
  getUploadFailureDiagnostics,
} from "../sandbox-upload-diagnostics";

const run = promisify(execFile);
const windowsDescribe = process.platform === "win32" ? describe : describe.skip;
const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

windowsDescribe("native Windows curl through Git Bash", () => {
  it.each([
    [200, "", false, false],
    [200, "", false, true],
    [403, "AccessDenied", false, false],
    [403, "SignatureDoesNotMatch", false, false],
    [403, null, true, false],
    [403, null, false, true],
  ] as const)(
    "preserves HTTP %s, code %s and exact bytes (oversized=%s, legacy=%s)",
    async (status, code, oversized, legacy) => {
      const shell = findGitBash();
      if (!shell)
        throw new Error("Windows upload acceptance requires Git Bash");
      const directory = await mkdtemp(join(tmpdir(), "hackerai-upload-"));
      const source = join(directory, "quoted ' UTF-8.txt");
      const payload = "owned upload UTF-8 λ\n";
      const requests: string[] = [];
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        requests.push(Buffer.concat(chunks).toString());
        res.writeHead(status, { "Content-Type": "application/xml" });
        const canonical =
          code === "SignatureDoesNotMatch"
            ? `<CanonicalRequest>PUT\n/PRIVATE-KEY\nPRIVATE-QUERY\ncontent-length:${req.headers["content-length"]}\nhost:localhost\n</CanonicalRequest>`
            : "";
        res.end(
          (oversized ? "PRIVATE".repeat(20000) : "") +
            `<Error><Code>${code ?? "AccessDenied"}</Code><Message>PRIVATE body</Message>${canonical}</Error>`,
        );
      });
      try {
        await writeFile(source, payload);
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/upload`;
        // Select Windows' own curl, not the MSYS build with its virtual filesystem.
        const curl = windowsSystemExecutable("curl.exe").replaceAll("\\", "/");
        const upload = buildPosixCurlUploadCommand(
          source.replaceAll("\\", "/"),
          endpoint,
          "text/plain",
          { signedContentLength: Buffer.byteLength(payload) - 1 },
        );
        const command = `curl() { ${legacy ? 'if [ "$1" = "--help" ]; then return 0; fi; ' : ""}${quote(curl)} "$@"; }\n${upload}`;
        const spec = buildShellSpawn(shell, "-c", command);
        const result = await run(shell, spec.args, {
          ...spec.options,
          timeout: 10_000,
        }).then(
          (value) => ({ ...value, code: 0 }),
          (error: { stdout: string; stderr: string; code: number }) => error,
        );
        expect(result.code).toBe(status === 403 ? 22 : 0);
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain("PRIVATE");
        expect(requests).toEqual([payload]);
        const diagnostics = getUploadFailureDiagnostics(
          endpoint,
          result.stderr,
        );
        expect(diagnostics).toMatchObject({
          upload_reported_http_status: status === 403 ? 403 : null,
          upload_reported_storage_code: status === 403 && !legacy ? code : null,
          upload_storage_diagnostic_present: status === 403 && !legacy,
        });
        expect(diagnostics.upload_canonical_length_check).toBe(
          code === "SignatureDoesNotMatch" ? "mismatch" : undefined,
        );
        // One byte fewer was signed than curl sent.
        expect(diagnostics.upload_canonical_length_direction).toBe(
          code === "SignatureDoesNotMatch" ? "larger" : undefined,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  // Git's curl decodes names through the ANSI code page. System curl already
  // opened these files and must keep working once Bash opens them instead.
  describe.each(["git", "system"] as const)("%s curl", (client) => {
    it.each([
      ["ASCII", "report's copy.txt", true],
      ["non-ASCII", "測試.txt", true],
      ["quoted non-ASCII", "測 試's $(echo x) file.txt", true],
      ["missing non-ASCII", "測試.txt", false],
    ])("uploads or rejects a %s file name", async (_case, name, exists) => {
      const shell = findGitBash();
      if (!shell)
        throw new Error("Windows upload acceptance requires Git Bash");
      const directory = await mkdtemp(join(tmpdir(), "hackerai-upload-"));
      const source = join(directory, name);
      const payload = Buffer.from([0, 13, 10, 26, 255, 10, 0]);
      const requests: Buffer[] = [];
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        requests.push(Buffer.concat(chunks));
        res.end();
      });
      try {
        // MSYS resolves a missing name to its .exe sibling; that must not be
        // uploaded in the requested file's place.
        await writeFile(exists ? source : `${source}.exe`, payload);
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        const upload = buildPosixCurlUploadCommand(
          source.replaceAll("\\", "/"),
          `http://127.0.0.1:${(server.address() as { port: number }).port}/upload`,
          "text/plain",
          { desktopWindowsBash: true },
        );
        const systemCurl = windowsSystemExecutable("curl.exe").replaceAll(
          "\\",
          "/",
        );
        // Git for Windows 2.56 moved x64 tools from mingw64 to ucrt64.
        const select =
          client === "system"
            ? `curl() { ${quote(systemCurl)} "$@"; }`
            : `export PATH="/ucrt64/bin:/mingw64/bin:/clangarm64/bin:$PATH"
case "$(command -v curl)" in /ucrt64/bin/*|/mingw64/bin/*|/clangarm64/bin/*|/usr/bin/*) ;; *) exit 97 ;; esac`;
        // Shell redirection must also work without MSYS argument conversion.
        const conversion = name.includes("$(")
          ? "export MSYS2_ARG_CONV_EXCL='*' MSYS_NO_PATHCONV=1"
          : "";
        const spec = buildShellSpawn(
          shell,
          "-c",
          `${select}\n${conversion}\n${upload}`,
        );
        const result = await run(shell, spec.args, {
          ...spec.options,
          timeout: 10_000,
        }).then(
          (value) => ({ ...value, code: 0 }),
          (error: { stdout: string; stderr: string; code: number }) => error,
        );
        expect(result).toMatchObject({
          code: exists ? 0 : 26,
          stdout: "",
          stderr: exists ? "" : "Failed to open upload file\n",
        });
        expect(requests).toEqual(exists ? [payload] : []);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    });
  });
});
