// Patches the vendored upstream Kanvas HTML (assets/kanvas.html) to use the plugin's store instead of
// Kanvas' local Python server. Fails fast if either anchor is missing or no longer unique.

const BOOT_ANCHOR = 'if (location.protocol.startsWith("http")) await open(serverStore());';
const BOOT_NEW = 'if (location.protocol.startsWith("http")) await open(bbStore());';
const FUNCTION_ANCHOR = "\nasync function boot() {";

const BB_STORE = `
function bbStore() {
  let sha = null;
  const base = location.pathname.replace(/\\/kanvas$/, "");
  const projectId = new URLSearchParams(location.search).get("projectId") || "";
  const withProject = (path, extra) => path + "?projectId=" + encodeURIComponent(projectId) + (extra || "");
  const boardUrl = withProject(base + "/board");
  const watchUrl = withProject(base + "/watch");
  const fileUrl = withProject(base + "/file");
  const lostError = (message) => Object.assign(new Error(message), { lost: true });
  const ask = async (url, opts = {}) => {
    try { return await fetch(url, opts); }
    catch (e) { throw lostError("the BB plugin cannot be reached"); }
  };
  const notifyParent = () => {
    if (parent === window) return;
    try { parent.postMessage({ type: "orchestrate:kanvas-changed" }, location.origin); } catch (e) {}
  };
  const detail = (r, text) => { let m = r.statusText; try { m = JSON.parse(text).error || m; } catch (e) {} return m; };
  const fetchBoard = async () => {
    const r = await ask(boardUrl, { cache: "no-store" });
    const text = await r.text();
    if (!r.ok) throw new Error(detail(r, text));
    const body = JSON.parse(text);
    return { board: normalize(body.board), sha256: body.sha256 };
  };
  return {
    kind: "server",
    async load() {
      const fresh = await fetchBoard();
      sha = fresh.sha256;
      return fresh.board;
    },
    // Kanvas calls poll() in a loop; the plugin holds this request until kanvas.json changes, so an idle
    // board costs no reads and changes arrive right away instead of a second late.
    async poll() {
      const r = await ask(sha ? withProject(base + "/watch", "&since=" + encodeURIComponent(sha)) : watchUrl, { cache: "no-store" });
      if (r.status === 304) return null;
      const text = await r.text();
      if (!r.ok) throw new Error(detail(r, text));
      const fresh = await fetchBoard();
      return { board: fresh.board, accept: () => { sha = fresh.sha256; notifyParent(); } };
    },
    async save(fn, base) {
      for (let attempt = 0; attempt < 6; attempt++) {
        const draft = clone(base);
        fn(draft);
        const r = await ask(boardUrl, {
          method: "PUT",
          headers: Object.assign({ "Content-Type": "application/json" }, sha ? { "If-Match": sha } : {}),
          body: serialize(draft),
        });
        const text = await r.text();
        if (r.ok || r.status === 409) {
          const body = JSON.parse(text);
          sha = body.sha256;
          if (r.ok) { notifyParent(); return { board: normalize(body.board), base }; }
          base = normalize(body.board);
          continue;
        }
        throw new Error(detail(r, text));
      }
      throw new Error("the board kept changing; try again");
    },
    imageUrl: (ref) => withProject(base + "/file", "&ref=" + encodeURIComponent(ref)),
    async upload(file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      const r = await ask(fileUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contentType: file.type || "", data: btoa(binary) }),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(detail(r, text));
      return JSON.parse(text).ref;
    },
  };
}
`;

function replaceOnce(haystack: string, needle: string, replacement: string): string {
  const at = haystack.indexOf(needle);
  if (at === -1 || haystack.indexOf(needle, at + 1) !== -1) {
    throw new Error(`kanvas.html anchor not unique or missing: ${JSON.stringify(needle)}`);
  }
  return haystack.slice(0, at) + replacement + haystack.slice(at + needle.length);
}

export function buildKanvasHtml(upstreamHtml: string): string {
  const patched = replaceOnce(upstreamHtml, BOOT_ANCHOR, BOOT_NEW);
  return replaceOnce(patched, FUNCTION_ANCHOR, `\n${BB_STORE}${FUNCTION_ANCHOR}`);
}
