import {
  canPreviewImageInline,
  isPdfFile,
  isTextViewableFile,
} from "../file-utils";

describe("canPreviewImageInline", () => {
  it.each([
    ["image/dng", "original"],
    ["image/x-dng", "original"],
    ["image/X-Adobe-DNG; charset=binary", "original"],
    ["image/jpeg", "IMG_0042.DNG"],
    ["image/tiff", "camera-original.dng"],
  ])("keeps %s named %s as a file card", (mediaType, fileName) => {
    expect(canPreviewImageInline(mediaType, fileName)).toBe(false);
  });

  it.each([
    ["image/png", "screenshot.png"],
    ["image/svg+xml", "diagram.svg"],
    ["image/heic", "photo.heic"],
    ["image/jpeg", undefined],
  ])("keeps the existing inline preview for %s", (mediaType, fileName) => {
    expect(canPreviewImageInline(mediaType, fileName)).toBe(true);
  });

  it("does not preview attachments without an image media type", () => {
    expect(canPreviewImageInline(undefined, "photo.png")).toBe(false);
    expect(canPreviewImageInline("application/pdf", "report.pdf")).toBe(false);
  });
});

describe("file-utils preview classification", () => {
  it("treats application/pdf files as PDFs", () => {
    const file = new File(["%PDF-1.7"], "report.pdf", {
      type: "application/pdf",
    });

    expect(isPdfFile(file)).toBe(true);
  });

  it("does not classify .pdf filenames as PDFs without the PDF media type", () => {
    const htmlFile = new File(["<script>alert(1)</script>"], "report.pdf", {
      type: "text/html",
    });
    const unknownFile = new File(["%PDF-1.7"], "report.pdf");

    expect(isPdfFile(htmlFile)).toBe(false);
    expect(isPdfFile(unknownFile)).toBe(false);
    expect(isTextViewableFile(htmlFile)).toBe(true);
  });

  it.each([
    [".bazelversion", ""],
    [".php-version", "application/octet-stream"],
    [".swift-version", ""],
    [".bun-version", "application/octet-stream"],
    [".deno-version", ""],
    ["rust-toolchain", "application/octet-stream"],
    [".clang-format", ""],
    [".clang-tidy", "application/octet-stream"],
    [".flake8", ""],
    [".htaccess", "application/octet-stream"],
    [".clangd", ""],
    [".swift-format", "application/octet-stream"],
    [".yamllint", ""],
    [".bash_aliases", "application/octet-stream"],
    [".login", ""],
    [".logout", "application/octet-stream"],
    ["build.zig.zon", ""],
    ["Sample.NUSPEC", "application/octet-stream"],
    ["export.har", ""],
    ["main.bicep", "application/octet-stream"],
    ["demo.http", ""],
    ["demo.iml", "application/octet-stream"],
    ["schema.graphqls", ""],
    ["schema.dbml", "application/octet-stream"],
    ["main.bicepparam", ""],
    ["test.rest", "application/octet-stream"],
    ["aclocal.m4", ""],
    ["macros", "application/x-m4"],
    ["build.coffee", ""],
    ["renovate.JSON5", "application/octet-stream"],
    ["schema.dtd", ""],
    ["source", "application/vnd.coffeescript"],
    ["config", "application/json5; charset=utf-8"],
    ["schema", "application/xml-dtd"],
    ["repo/.dockerignore", ""],
    [".gitignore", "application/octet-stream"],
    [".gitattributes", ""],
    [".gitmodules", ""],
    [".gitconfig", "application/octet-stream"],
    [".git-blame-ignore-revs", ""],
    [".github/CODEOWNERS", ""],
    [".profile", ""],
    [".bash_profile", "application/octet-stream"],
    [".bash_login", ""],
    [".zprofile", ""],
    [".zshenv", ""],
    [".zlogin", ""],
    [".bash_logout", ""],
    [".zlogout", "application/octet-stream"],
    [".mailmap", ""],
    ["NOTICE", "application/octet-stream"],
    ["AUTHORS", ""],
    ["CONTRIBUTORS", "application/octet-stream"],
    ["CHANGELOG", ""],
    [".node-version", "application/octet-stream"],
    [".python-version", ""],
    [".ruby-version", "application/octet-stream"],
    [".tool-versions", ""],
    [".java-version", "application/octet-stream"],
    [".go-version", ""],
    [".terraform-version", "application/octet-stream"],
    ["Fastfile", ""],
    ["Appfile", "application/octet-stream"],
    ["tasks.rake", ""],
    ["project.gemspec", "application/octet-stream"],
    ["Example.podspec", ""],
    ["main.tf", "application/octet-stream"],
    ["dev.tfvars", ""],
    ["settings.hcl", "application/octet-stream"],
    ["user.proto", ""],
    ["schema.prisma", "application/octet-stream"],
    ["defs.bzl", ""],
    ["BUILD.bazel", "application/octet-stream"],
    ["flake.nix", ""],
    ["Card.astro", "application/octet-stream"],
    ["index.html.erb", ""],
    ["demo.code-workspace", "application/octet-stream"],
    ["workspace", "application/x-code-workspace"],
    [".editorconfig", ""],
    [".prettierrc", ""],
    [".npmrc", "application/octet-stream"],
    ["Dockerfile", ""],
    ["Containerfile", "application/octet-stream"],
    ["GNUmakefile", ""],
    ["Pipfile", ""],
    ["LICENSE-MIT", ""],
    ["LICENCE", ""],
    ["COPYING", ""],
    ["src\\go.mod", "audio/x-mod"],
    ["go.mod", "application/x-object"],
    ["go.mod", "video/mpeg"],
    ["go.sum", ""],
    ["go.work", ""],
    ["report.pl", "application/x-perl"],
    ["fields.awk", "application/x-awk"],
    ["setup.csh", "application/x-csh"],
    ["Module.pm", ""],
    ["script.pl", ""],
    ["setup.PS1", ""],
    ["build.bat", "application/octet-stream"],
    ["install.cmd", ""],
    ["script", "application/x-powershell"],
    ["script", "application/x-bat"],
  ])("previews %s (type %j) as text", (fileName, type) => {
    const file = new File(["print 1;\n"], fileName, { type });

    expect(isTextViewableFile(file)).toBe(true);
  });

  it.each([
    ["other.zon", ""],
    ["build.zig.zon", "application/zip"],
    ["demo.iml", "image/png"],
    ["nuspec", ""],
    ["test.http.exe", ""],
    ["NOTICE.zip", "application/zip"],
    ["main.tf", "image/png"],
    ["tf", ""],
    ["Fastfile.bin", ""],
    ["Dockerfile", "image/png"],
    ["tracker.mod", "audio/x-mod"],
    ["camera.mod", "video/mpeg"],
    ["clip.mpg", "video/mpeg"],
    ["other.sum", ""],
    ["custom.work", ""],
    ["Dockerfile.exe", ""],
    ["LICENSE-MIT.zip", "application/zip"],
    ["settings.npmrc", ""],
    ["backup.profile", ""],
    [".gitconfig", "image/png"],
    [".dockerignore.png", "image/png"],
    ["Pipfile/data.bin", ""],
  ])("keeps unrelated files such as %s out of text previews", (name, type) => {
    expect(isTextViewableFile(new File([""], name, { type }))).toBe(false);
  });

  it("does not preview binary attachments as text", () => {
    const file = new File(["MZ"], "setup.exe", {
      type: "application/x-msdownload",
    });

    expect(isTextViewableFile(file)).toBe(false);
  });
});
