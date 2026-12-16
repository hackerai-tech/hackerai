"use strict";
// Signed-in VM jobs share a loopback WebView, but each reviewed worktree
// has its own session sealing key. Keep the previously enrolled build's native
// cookie names. Other builds get their own names on *both* writes and clears.
// No session contents are parsed, persisted, exported or moved between builds.
const prefix = "ha-preview-";
const auth = /^(?:wos-|workos-)/i;
function partition(slot) {
  if (
    typeof slot !== "string" ||
    (slot !== "original" && !/^[0-9a-f]{32}$/.test(slot))
  )
    throw Error("Invalid preview partition");
  const own = slot === "original" ? "" : prefix + slot + "-";

  // Node IncomingMessage headers use lowercase names and one joined Cookie field.
  function request(headers) {
    if (!headers.cookie) return;
    const keep = [];
    for (const raw of headers.cookie.split(";")) {
      const pair = raw.trim();
      const sep = pair.indexOf("=");
      if (sep < 1) continue;
      const name = pair.slice(0, sep).trim();
      if (name.startsWith(prefix)) {
        if (own && name.startsWith(own) && auth.test(name.slice(own.length)))
          keep.push(pair.slice(own.length));
      } else if (!own || !auth.test(name)) keep.push(pair);
    }
    if (keep.length) headers.cookie = keep.join("; ");
    else delete headers.cookie;
  }

  // Keep Set-Cookie lines separate. Expires may contain a comma.
  function response(headers) {
    if (!headers["set-cookie"]) return;
    headers["set-cookie"] = headers["set-cookie"].flatMap((line) => {
      const pair = line.trimStart();
      if (pair.startsWith(prefix)) return [];
      return [auth.test(pair) ? own + pair : line];
    });
    if (!headers["set-cookie"].length) delete headers["set-cookie"];
  }
  return { request, response };
}
module.exports = { partition };
