const $ = (id) => document.getElementById(id);
const CONCURRENCY = 6;
const FETCH_TIMEOUT = 60_000;
const STALL_TIMEOUT = 60_000; // 動画の受信がこの時間途切れたら失敗とみなす
const REFERER_RULE_ID = 1;

const selected = new Set();
let tabs = [];
let folder = null;
let running = null; // 実行中のみ AbortController

// ---------- ページ内で実行する関数（外側の変数は参照できない） ----------

// img / video の URL を集める。scroll が true なら下までスクロールしながら集める。
async function collectInPage(scroll, kinds) {
  const found = new Map(); // URL -> "image" | "video"
  const visit = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.localName === "img" && kinds.includes("image")) {
        const url = el.currentSrc || el.src;
        if (url) found.set(url, "image");
      } else if (el.localName === "video" && kinds.includes("video")) {
        const url = el.currentSrc || el.src || el.querySelector("source[src]")?.src;
        if (url) found.set(url, "video");
      }
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  };
  visit(document);
  if (scroll) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const page = document.scrollingElement || document.documentElement;
    const startY = page.scrollTop;
    const deadline = Date.now() + 60_000; // 無限スクロール対策
    let atBottom = 0;
    while (atBottom < 3 && Date.now() < deadline) {
      const before = page.scrollTop;
      page.scrollTo({ top: before + innerHeight * 0.8, behavior: "instant" });
      await sleep(250);
      visit(document);
      atBottom = page.scrollTop <= before + 1 ? atBottom + 1 : 0;
    }
    page.scrollTo({ top: startY, behavior: "instant" });
  }
  return [...found];
}

// 拡張機能側で取得できない画像（blob: など）をページ内で取得し、data URL で返す
async function fetchInPage(url) {
  try {
    const res = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(30_000) });
    if (res.ok) {
      const blob = await res.blob();
      if (blob.size > 40_000_000) return "too-large"; // 拡張機能へ渡せる大きさの上限
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    }
  } catch { /* 次の方法を試す */ }
  try {
    const img = [...document.images].find((i) => i.currentSrc === url || i.src === url);
    if (!img?.naturalWidth) return null;
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img, 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

// ---------- 画像の取得 ----------

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const MIME_EXT = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
  "image/avif": "avif", "image/svg+xml": "svg", "image/bmp": "bmp", "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico", "image/tiff": "tif", "image/jxl": "jxl", "image/heic": "heic",
  "image/apng": "png",
};

// 中身から拡張子を判定する。画像でなければ null（ログイン画面の HTML などを保存しないため）
async function detectExt(blob) {
  const bytes = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  const ascii = String.fromCharCode(...bytes);
  if (ascii.startsWith("\xff\xd8\xff")) return "jpg";
  if (ascii.startsWith("\x89PNG")) return "png";
  if (ascii.startsWith("GIF8")) return "gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "webp";
  if (ascii.slice(4, 8) === "ftyp" && /avi[fs]/.test(ascii.slice(8, 32))) return "avif";
  if (ascii.startsWith("BM")) return "bmp";
  if (ascii.startsWith("\0\0\x01\0")) return "ico";
  if (/<!doctype html|<html/i.test(ascii)) return null;
  if (/<svg[\s>]/i.test(ascii)) return "svg";
  const mime = blob.type.split(";")[0].trim().toLowerCase();
  return blob.size > 0 && mime.startsWith("image/") ? MIME_EXT[mime] ?? "img" : null;
}

function detectVideoExt(bytes, mime) {
  const ascii = String.fromCharCode(...bytes.slice(0, 1024));
  if (ascii.trimStart().startsWith("#EXTM3U")) throw new Error(STREAMING);
  if (ascii.slice(4, 8) === "ftyp") return ascii.slice(8, 10) === "qt" ? "mov" : "mp4";
  if (ascii.startsWith("\x1a\x45\xdf\xa3")) return ascii.includes("webm") ? "webm" : "mkv";
  if (ascii.startsWith("OggS")) return "ogv";
  if (/<!doctype html|<html|<\?xml/i.test(ascii)) return null;
  const type = mime.split(";")[0].trim().toLowerCase();
  if (!bytes.length || !type.startsWith("video/")) return null;
  return { "video/mp4": "mp4", "video/webm": "webm", "video/ogg": "ogv", "video/quicktime": "mov", "video/mp2t": "ts" }[type] ?? "video";
}

const STREAMING = "ストリーミング配信の動画のため保存できません";
const DISCONNECTED = "通信エラーで受信できませんでした";

// 先頭だけ読んで形式を確かめ、残りは受信しながら書き込めるように返す
async function downloadVideo({ url, frameId }, tabId, signal, onBytes) {
  if (url.startsWith("blob:")) {
    const [result] = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] }, func: fetchInPage, args: [url],
      }), 40_000, "タイムアウトしました");
    signal.throwIfAborted();
    if (result?.result === "too-large") throw new Error("ページ内で作られた動画が大きすぎるため保存できません");
    if (!result?.result) throw new Error(STREAMING);
    const blob = await (await fetch(result.result)).blob();
    const ext = detectVideoExt(new Uint8Array(await blob.slice(0, 1024).arrayBuffer()), blob.type);
    if (!ext) throw new Error("動画ではないデータが返されました");
    onBytes(blob.size);
    return { ext, chunks: [blob] };
  }

  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  const guard = (promise) => withTimeout(promise, STALL_TIMEOUT, "タイムアウトしました");
  try {
    const res = await guard(fetch(url, { credentials: "include", signal: combined }));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const head = [];
    let size = 0;
    let done = false;
    while (size < 1024 && !done) {
      const part = await guard(reader.read());
      done = part.done;
      if (part.value) { head.push(part.value); size += part.value.length; }
    }
    const bytes = new Uint8Array(await new Blob(head).slice(0, 1024).arrayBuffer());
    const ext = detectVideoExt(bytes, res.headers.get("content-type") ?? "");
    if (!ext) throw new Error("動画ではないデータが返されました");
    const chunks = (async function* () {
      try {
        for (const value of head) { onBytes(value.length); yield value; }
        while (!done) {
          const part = await guard(reader.read());
          if (part.done) break;
          onBytes(part.value.length);
          yield part.value;
        }
      } catch (e) {
        if (e instanceof TypeError) throw new Error(DISCONNECTED);
        throw e;
      } finally {
        stop.abort(); // 書き込みに失敗したときも通信を止める
      }
    })();
    return { ext, chunks };
  } catch (e) {
    stop.abort();
    if (e instanceof TypeError) throw new Error(DISCONNECTED);
    throw e;
  }
}

async function downloadImage({ url, frameId }, tabId, signal) {
  let reason = "画像を取得できませんでした";
  if (!url.startsWith("blob:")) {
    try {
      const res = await fetch(url, {
        credentials: "include",
        signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT)]),
      });
      if (res.ok) {
        const blob = await res.blob();
        const ext = await detectExt(blob);
        if (ext) return { ext, chunks: [blob] };
        reason = "画像ではないデータが返されました";
      } else {
        reason = `HTTP ${res.status}`;
      }
    } catch (e) {
      signal.throwIfAborted();
      if (e.name === "TimeoutError") reason = "タイムアウトしました";
    }
  }
  try {
    const [result] = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] }, func: fetchInPage, args: [url],
      }), 40_000, "timeout");
    if (result?.result?.startsWith("data:")) {
      const blob = await (await fetch(result.result)).blob();
      const ext = await detectExt(blob);
      if (ext) return { ext, chunks: [blob] };
    }
  } catch { /* 元の失敗理由を返す */ }
  signal.throwIfAborted();
  throw new Error(reason);
}

// 参照元（Referer）がないと画像を返さないサイトのため、この拡張機能の通信にだけ付ける
async function setReferer(pageUrl) {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [REFERER_RULE_ID],
    addRules: pageUrl ? [{
      id: REFERER_RULE_ID,
      action: {
        type: "modifyHeaders",
        requestHeaders: [{ header: "referer", operation: "set", value: `${new URL(pageUrl).origin}/` }],
      },
      condition: { initiatorDomains: [chrome.runtime.id], resourceTypes: ["xmlhttprequest"] },
    }] : [],
  });
}

// ---------- 画像・動画の収集 ----------

async function ensureLoaded(tab) {
  if (!tab.discarded) return;
  await chrome.tabs.reload(tab.id);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    const now = await chrome.tabs.get(tab.id);
    if (now.status === "complete" && !now.discarded) return;
  }
}

async function collect(tab, scroll, kinds) {
  const found = new Map(); // URL（#以降を除く） -> { url, kind, frameId }
  const run = async (target, withScroll) => {
    const results = await withTimeout(
      chrome.scripting.executeScript({ target, func: collectInPage, args: [withScroll, kinds] }),
      90_000, "ページが応答しません");
    for (const { frameId, result } of results) {
      for (const [url, kind] of result ?? []) {
        const key = /^https?:/.test(url) ? url.split("#")[0] : url;
        if (!found.has(key)) found.set(key, { url: key, kind, frameId });
      }
    }
  };

  let previous = null;
  try {
    if (scroll) {
      // 裏にあるタブでは遅延読み込みが動かないので、一時的に前面へ出す
      [previous] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
      await chrome.tabs.update(tab.id, { active: true });
      await run({ tabId: tab.id, frameIds: [0] }, true);
    }
    await run({ tabId: tab.id, allFrames: true }, false);
  } finally {
    if (previous && previous.id !== tab.id) {
      await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
    }
  }
  return [...found.values()];
}

// ---------- ファイル保存 ----------

function safeName(text, max) {
  const name = text
    .replace(/[\\/:*?"<>|~\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/\s+/g, " ");
  return [...name].slice(0, max).join("").replace(/^[. ]+|[. ]+$/g, "");
}

function baseName({ url, kind }) {
  if (!/^https?:/.test(url)) return kind;
  let last = new URL(url).pathname.split("/").pop();
  try { last = decodeURIComponent(last); } catch { /* そのまま使う */ }
  return safeName(last.replace(/\.[a-z0-9]{2,5}$/i, ""), 60) || kind;
}

async function exists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (e) {
    if (e.name === "NotFoundError") return false;
    if (e.name === "TypeMismatchError") return true;
    throw e;
  }
}

async function writeUnique(dir, stem, ext, chunks, used) {
  for (let n = 1; ; n++) {
    const name = `${stem}${n > 1 ? `_${n}` : ""}.${ext}`;
    const key = name.toLowerCase();
    if (used.has(key)) continue;
    used.add(key); // 並行処理どうしの衝突を防ぐため、確認の前に予約する
    if (await exists(dir, name)) continue;
    const file = await dir.getFileHandle(name, { create: true });
    let writer;
    try {
      writer = await file.createWritable();
      for await (const chunk of chunks) await writer.write(chunk);
      await writer.close();
    } catch (e) {
      await writer?.abort().catch(() => {});
      await dir.removeEntry(name).catch(() => {}); // 空ファイルを残さない
      throw e;
    }
    return;
  }
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ---------- 実行 ----------

async function saveTab(tab, root, options, signal, report) {
  await ensureLoaded(tab);
  signal.throwIfAborted();
  const items = await collect(tab, options.scroll, options.kinds);
  signal.throwIfAborted();
  report.total += items.length;
  report.update();
  if (!items.length) return;

  const dir = options.subfolder
    ? await root.getDirectoryHandle(`${safeName(tab.title || "", 60) || "tab"}_${options.stamp}_${tab.id}`, { create: true })
    : root;
  const used = options.subfolder ? new Set() : options.used;
  await setReferer(tab.url);

  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      signal.throwIfAborted();
      const index = next++;
      const item = items[index];
      try {
        const { ext, chunks } = item.kind === "video"
          ? await downloadVideo(item, tab.id, signal, (n) => report.addBytes(n))
          : await downloadImage(item, tab.id, signal);
        const stem = `${String(index + 1).padStart(3, "0")}_${baseName(item)}`;
        await writeUnique(dir, stem, ext, chunks, used);
        report.saved[item.kind]++;
      } catch (e) {
        if (signal.aborted) throw e;
        report.fail(item.url.slice(0, 300), e.message);
      }
      report.update();
    }
  };
  // 中止時も、全ワーカーが止まってから戻る
  const results = await Promise.allSettled(Array.from({ length: CONCURRENCY }, worker));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

async function save() {
  if (running) return;
  running = new AbortController();
  const { signal } = running;
  const targets = tabs.filter((t) => selected.has(t.id));
  const options = {
    kinds: ["image", "video"].filter((kind) => $(kind).checked),
    scroll: $("scroll").checked,
    subfolder: $("subfolder").checked,
    stamp: timestamp(),
    used: new Set(),
  };
  let current = "";
  const report = {
    total: 0, saved: { image: 0, video: 0 }, failed: 0, videoBytes: 0, drawn: 0,
    addBytes(n) {
      this.videoBytes += n;
      if (Date.now() - this.drawn > 200) this.update();
    },
    fail(target, message) {
      this.failed++;
      this.addError(target, message);
    },
    addError(target, message) {
      const li = document.createElement("li");
      li.textContent = `${message}: ${target}`;
      $("errors").querySelector("ul").append(li);
      $("errors").hidden = false;
      $("errors").querySelector("summary").textContent =
        `保存できなかったもの（${$("errors").querySelectorAll("li").length}件）`;
    },
    update() {
      $("progress").max = this.total || 1;
      const done = this.saved.image + this.saved.video + this.failed;
      $("progress").value = done;
      $("status").textContent = `${current}\n${done} / ${this.total} 件`
        + (this.videoBytes ? `（動画 ${(this.videoBytes / 1e6).toFixed(1)} MB 受信）` : "");
      this.drawn = Date.now();
    },
  };

  $("errors").hidden = true;
  $("errors").querySelector("ul").replaceChildren();
  $("progress").hidden = false;
  $("cancel").hidden = false;
  $("status").textContent = "";
  refreshButtons();

  let outcome = "完了";
  try {
    if (await folder.requestPermission({ mode: "readwrite" }) !== "granted") {
      throw new Error("フォルダへの書き込みが許可されませんでした");
    }
    for (const [i, tab] of targets.entries()) {
      current = `タブ ${i + 1} / ${targets.length}: ${tab.title}`;
      report.update();
      try {
        await saveTab(tab, folder, options, signal, report);
      } catch (e) {
        if (signal.aborted) throw e;
        report.addError(tab.title, `タブを処理できませんでした（${e.message}）`);
      }
    }
  } catch (e) {
    outcome = signal.aborted ? "中止しました" : `エラー: ${e.message}`;
  } finally {
    await setReferer(null).catch(() => {});
    running = null;
    $("progress").hidden = true;
    $("cancel").hidden = true;
    $("cancel").disabled = false;
    $("status").textContent = `${outcome}。保存: 画像 ${report.saved.image} 枚、動画 ${report.saved.video} 本`
      + (report.failed ? `、失敗 ${report.failed} 件` : "")
      + (outcome === "完了" && !report.total ? "（対象の画像・動画が見つかりませんでした）" : "");
    await loadTabs();
  }
}

// ---------- 画面 ----------

function refreshButtons() {
  $("save").disabled = !!running || !folder || !selected.size || !($("image").checked || $("video").checked);
  $("save").textContent = selected.size ? `${selected.size} 個のタブから保存` : "保存";
  $("pick").disabled = !!running;
  $("all").checked = tabs.length > 0 && selected.size === tabs.length;
  $("all").indeterminate = selected.size > 0 && selected.size < tabs.length;
  for (const el of document.querySelectorAll("input")) el.disabled = !!running;
}

async function loadTabs() {
  if (running) return;
  const found = (await chrome.tabs.query({})).filter((t) => /^https?:/.test(t.url || ""));
  if (running) return; // 問い合わせ中に保存が始まった場合
  tabs = found;
  for (const id of selected) if (!tabs.some((t) => t.id === id)) selected.delete(id);
  const items = tabs.map((tab) => {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = selected.has(tab.id);
    box.addEventListener("change", () => {
      if (box.checked) selected.add(tab.id); else selected.delete(tab.id);
      refreshButtons();
    });
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = title.title = tab.title || tab.url;
    const host = document.createElement("span");
    host.className = "host";
    host.textContent = new URL(tab.url).host;
    label.append(box, title, host);
    li.append(label);
    return li;
  });
  if (!items.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Webページのタブがありません";
    items.push(li);
  }
  $("tabs").replaceChildren(...items);
  refreshButtons();
}

// 選んだフォルダを次回も使えるよう IndexedDB に覚えておく
function storage(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("settings", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const request = action(open.result.transaction("kv", mode).objectStore("kv"));
      request.onsuccess = () => { resolve(request.result); open.result.close(); };
      request.onerror = () => { reject(request.error); open.result.close(); };
    };
  });
}

function setFolder(handle) {
  folder = handle;
  $("folder").textContent = handle ? `📁 ${handle.name}` : "未選択";
  refreshButtons();
}

$("pick").addEventListener("click", async () => {
  try {
    const handle = await showDirectoryPicker({ id: "images", mode: "readwrite", startIn: "pictures" });
    setFolder(handle);
    await storage("readwrite", (s) => s.put(handle, "folder"));
  } catch (e) {
    if (e.name !== "AbortError") $("status").textContent = `フォルダを選択できませんでした: ${e.message}`;
  }
});
$("all").addEventListener("change", () => {
  selected.clear();
  if ($("all").checked) for (const t of tabs) selected.add(t.id);
  loadTabs();
});
for (const kind of ["image", "video"]) $(kind).addEventListener("change", refreshButtons);
$("save").addEventListener("click", save);
$("cancel").addEventListener("click", () => {
  $("cancel").disabled = true;
  running?.abort();
});

let reloadTimer;
const scheduleReload = () => {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(loadTabs, 200);
};
chrome.tabs.onCreated.addListener(scheduleReload);
chrome.tabs.onRemoved.addListener(scheduleReload);
chrome.tabs.onUpdated.addListener((_id, change) => {
  if (change.title || change.url) scheduleReload();
});

const initial = Number(new URLSearchParams(location.search).get("tab"));
if (initial) selected.add(initial);
setFolder(await storage("readonly", (s) => s.get("folder")).catch(() => null) ?? null);
await loadTabs();
