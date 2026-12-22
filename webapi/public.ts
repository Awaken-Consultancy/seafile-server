import { Hono, type Context } from "hono";
import type { SQL } from "bun";
import { anonThrottled, throttle } from "./auth";
import { avatar } from "./client";
import { authorNames, codePointCompare, folderTags, rpc, type Settings } from "./native";
import { cookies, englishOnly, escapejs, maskCsrf, newCsrf, readWeb, sameConstance, setCsrf, viewport, type Web } from "./web";
import { Fallback, fallback, isoTime, pyQuote, query, WriteFailed } from "./writes";
import { publicZipRoutes } from "./zip";

// Anonymous visitors of plain links: no password, user scope or login. Go repeats Seahub's
// library checks as the link's owner. Everything else returns 418, so Seahub answers.

// Written by export_public.py at Seahub startup.
type Public = {
  ready: boolean; pages: Record<string, string>; crumb: string; icons: Record<string, string>;
  kinds: Record<string, { type: string; page: boolean; err: [string, string] | null }>;
  maxUpload: number; previewMax: number; custom: Record<string, boolean>;
  thumbnailSizes: { list: number; grid: number }; thumbnailTypes: string[];
};
type Link = { username: string; repo_id: string; path: string; s_type: string; permission: string };
type Entry = { name: string; id: string; size: number; mtime: number; dir: boolean };
type Info = { name: string; head: string; max: number; size: number; mtime?: number; token: string; entries: Entry[] };

const TOKEN = ":token{[a-f0-9]+}";
const strip = (p: string) => p.replace(/^\/+|\/+$/g, "");
const folder = (p: string) => strip(p) ? "/" + strip(p) + "/" : "/"; // normalize_dir_path
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const join = (a: string, b: string) => a.endsWith("/") ? a + b : a + "/" + b; // posixpath.join, b relative

// django.utils.html.escape
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, ch =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[ch]!);

// One pass, so a file named "{{j_token}}" is not expanded again.
export function fill(page: string, values: Record<string, string>) {
  return page.replace(/\{\{(?:([hj])_)?([a-z]+)\}\}/g, (_, kind, key) => {
    if (!Object.hasOwn(values, key)) throw new Error("unknown placeholder");
    return kind === "h" ? escapeHtml(values[key]) : kind === "j" ? escapejs(values[key]) : values[key];
  });
}

// os.path.splitext(name)[1][1:].lower()
export function extension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 && /[^.]/.test(name.slice(0, dot)) ? name.slice(dot + 1).toLowerCase() : "";
}

const kindOf = (site: Public, ext: string) => site.kinds[Object.hasOwn(site.kinds, ext) ? ext : ""];

// gen_path_link
export function crumbs(unit: string, path: string, root: string) {
  const names = path.slice(1).split("/");
  return [[root, "/"], ...names.map((name, i) => [name, "/" + names.slice(0, i + 1).join("/")])]
    .map(([crumb, crumbpath]) => fill(unit, { crumb, crumbpath })).join("");
}

// FILE_TYPE_FOR_NEW_FILE_LINK: their viewers load the file from its permanent address.
const served = (type: string) => ["PDF", "Video", "Markdown"].includes(type);

const userThrottled = throttle(3000);

export function publicApp(sql: SQL) {
  const app = new Hono<{ Bindings: Bun.Server<unknown> }>();

  // What every visit needs: exported settings that still hold and a visitor without a session.
  async function visitor(c: Context<{ Bindings: Bun.Server<unknown> }>) {
    const read = (name: string) => Bun.file(`/run/seafile-public/${name}.json`).json().catch(fallback);
    const [web, site, settings]: [Web | null, Public, Settings & { fileServerRoot?: string }] =
      await Promise.all([readWeb(), read("public"), read("settings")]);
    const cookie = c.req.header("Cookie") ?? "";
    // web.csrf is null for custom ALLOWED_HOSTS or forwarded-host settings.
    if (!web?.ready || !web.csrf || !site.ready || !settings.nativeReads || !settings.fileServerRoot ||
        c.req.header("Authorization") || c.req.header("X-Requested-With") || cookie.includes(web.sessionCookie) ||
        !englishOnly(c, web)) return fallback();
    const known = cookies(cookie).get(web.csrfCookie);
    if (known !== undefined && !/^[A-Za-z0-9]{32}$/.test(known)) return fallback();
    if (!await sameConstance(sql, web)) return fallback();
    c.header("X-Seafile-Backend", "hono");
    return { web, site, settings, root: settings.fileServerRoot, csrf: known ?? newCsrf() };
  }
  type Visitor = Awaited<ReturnType<typeof visitor>>;

  // Read on every request: a deleted, expired or newly protected link must stop working at once.
  async function link(token: string, type: "d" | "f" | "u" | "thumbnail") {
    const rows: Link[] = type === "u" ? await sql`
        SELECT username, repo_id, path, 'u' AS s_type, '' AS permission FROM share_uploadlinkshare
        WHERE token=${token} AND password IS NULL AND (expire_date IS NULL OR expire_date >= UTC_TIMESTAMP(6))
          AND NOT EXISTS (SELECT 1 FROM share_fileshare WHERE token=${token})` : await sql`
        SELECT username, repo_id, path, s_type, permission FROM share_fileshare
        WHERE token=${token} AND password IS NULL AND (expire_date IS NULL OR expire_date >= UTC_TIMESTAMP(6))
          AND user_scope='all_users' AND permission IN ('view_download', 'view_only', 'view_download_upload')
          AND NOT EXISTS (SELECT 1 FROM share_uploadlinkshare WHERE token=${token})`;
    if (rows.length !== 1) return fallback();
    const kind = rows[0].s_type;
    if (type === "thumbnail" ? kind !== "d" && kind !== "f" : kind !== type) return fallback();
    return rows[0];
  }

  const open = (share: Link, kind: "page" | "list" | "file", args: object = {}) => rpc<Info>("public", share.username, {
    repo: share.repo_id, link: "/" + strip(share.path), path: "/", kind, ...args });

  // The first change of a visit, after every check. A failed update may have counted, so it is never retried.
  async function count(token: string, type: "d" | "f" | "u") {
    const done = await (type === "u" ? sql`UPDATE share_uploadlinkshare SET view_cnt=view_cnt+1 WHERE token=${token}` :
      sql`UPDATE share_fileshare SET view_cnt=view_cnt+1 WHERE token=${token}`).catch(() => { throw new WriteFailed(); });
    if (!done.affectedRows) fallback();
  }

  // Like Seahub, serve the visitor even if the event is lost.
  const audit = (c: Context, share: Link, path: string) => rpc("public-audit", share.username, {
    repo: share.repo_id, path, ip: (c.req.header("X-Forwarded-For") ?? "").split(",")[0],
    agent: c.req.header("User-Agent") ?? "" }).catch(() => console.warn("audit event lost"));

  // Everything that can fail comes before the caller counts the visit.
  async function render(c: Context, v: Visitor, share: Link, name: string, values: Record<string, string>) {
    // An uploaded logo changes the page without a restart.
    const files = Object.keys(v.site.custom);
    const exist = await rpc<boolean[]>("files", share.username, { files });
    if (files.some((file, i) => exist[i] !== v.site.custom[file])) return fallback();
    const owner = (await authorNames(sql, [share.username]))(share.username).name;
    return fill(v.site.pages[name], { ...values, owner, repo: share.repo_id, token: c.req.param("token")!,
      url: new URL(c.req.url).pathname, csrf: maskCsrf(v.csrf), viewport: viewport(c.req.header("User-Agent"), c.req.header("Accept")) });
  }

  function page(c: Context, v: Visitor, html: string) {
    setCsrf(c, v.web, v.csrf);
    c.header("Vary", "Cookie, Accept-Language");
    c.header("Content-Language", "en");
    return c.body(html, 200, { "Content-Type": "text/html; charset=utf-8" });
  }

  function redirect(c: Context, url: string) {
    c.header("Location", url);
    c.header("Content-Language", "en");
    return c.body("", 302, { "Content-Type": "text/html; charset=utf-8" });
  }

  function reply(c: Context, body: unknown) {
    c.header("Vary", "Accept-Language, Cookie");
    if (!c.res.headers.has("Allow")) c.header("Allow", "GET, HEAD, OPTIONS");
    c.header("Content-Language", "en");
    return c.json(body);
  }

  // DRF throttles before the view runs.
  async function api(c: Context<{ Bindings: Bun.Server<unknown> }>, limit = userThrottled) {
    if (!["*/*", "application/json", "application/json, text/plain, */*"].includes(c.req.header("Accept") || "*/*")) fallback();
    const v = await visitor(c);
    const ident = c.req.header("X-Forwarded-For")?.replace(/\s/g, "");
    if (!ident) return fallback();
    return { ...v, limited: limit(c, ident) };
  }

  app.use("*", async (c, next) => {
    // Allow slow requests to finish before Bun closes the connection.
    c.env.timeout(c.req.raw, 60);
    await next();
  });

  // share_link_thumbnail_get never counts a visit or mints a download token.
  app.get("/thumbnail/*", async c => {
    const { web } = await visitor(c);
    if (!web.cachedThumbnails || c.req.method !== "GET" ||
        ["Range", "If-Range", "If-Match", "If-None-Match", "If-Unmodified-Since"]
          .some(h => c.req.header(h) !== undefined)) return fallback();
    const match = /^\/thumbnail\/([a-f0-9]+)\/([1-9]\d{0,3})\/([^/].*)$/.exec(new URL(c.req.url).pathname);
    // Seahub resolves 36-character strings as library IDs before matching tokens.
    if (!match || match[1].length === 36) return fallback();
    const [, token, size, raw] = match;
    let file: string;
    try { file = decodeURIComponent(raw); } catch { return fallback(); }
    const since = c.req.header("If-Modified-Since");
    if (since && new Date(since).toUTCString() !== since) return fallback();
    const share = await link(token, "thumbnail");
    // For a file link Seahub ignores the trailing path and always reads that file.
    const { data, mtime } = await rpc<{ data: string; mtime: number }>("public", share.username, {
      repo: share.repo_id, link: "/" + strip(share.path), path: share.s_type === "d" ? "/" + file : "/",
      kind: "thumbnail", size: Number(size),
    }, 25_000);
    c.header("Vary", "Accept-Language, Cookie");
    c.header("Content-Language", "en");
    if (mtime) c.header("Last-Modified", new Date(mtime * 1000).toUTCString()); // none for a new thumbnail
    if (since && mtime && Date.parse(since) >= mtime * 1000) return c.body(null, 304);
    return c.body(Buffer.from(data, "base64"), 200, { "Content-Type": "image/jpeg" });
  });

  // view_shared_dir
  app.get(`/d/${TOKEN}/`, async c => {
    const v = await visitor(c);
    const get = query(c, ["p", "mode"]);
    const token = c.req.param("token");
    const share = await link(token, "d");
    const path = folder(get("p") ?? "/");
    const mode = (get("mode") ?? "list") === "list" ? "list" : "grid";
    const info = await open(share, "page", { path: "/" + strip(path) });
    if (info.max !== v.site.maxUpload) return fallback();
    const real = folder(join(folder(share.path), strip(path)));
    const html = await render(c, v, share, "folder", {
      name: share.path === "/" ? info.name : base(real.slice(0, -1)), real, path, mode, thumb: String(v.site.thumbnailSizes[mode]),
      candownload: String(share.permission !== "view_only"), canupload: String(share.permission === "view_download_upload") });
    if (path === "/") await count(token, "d");
    return page(c, v, html);
  });

  // view_shared_upload_link
  app.get(`/u/d/${TOKEN}/`, async c => {
    const v = await visitor(c);
    query(c, []);
    const token = c.req.param("token");
    const share = await link(token, "u");
    const info = await open(share, "page", { token: "upload-link" });
    const photo = await avatar(sql, v.settings, share.username, share.username, v.settings.avatars?.size ?? 0);
    if (info.max !== v.site.maxUpload || !photo) return fallback();
    const html = await render(c, v, share, "upload", {
      name: share.path === "/" ? info.name : base(share.path.slice(0, -1)), path: share.path, avatar: photo.url });
    await count(token, "u");
    return page(c, v, html);
  });

  // The parts of view_shared_file and view_file_via_shared_dir that do not depend on the file's content.
  const file = (type: "f" | "d") => async (c: Context<{ Bindings: Bun.Server<unknown> }>) => {
    const v = await visitor(c);
    const get = query(c, type === "d" ? ["p", "dl", "raw"] : ["dl", "raw"]);
    const token = c.req.param("token")!;
    const share = await link(token, type);
    const inside = type === "d";
    const path = "/" + strip(inside ? get("p") ?? "" : share.path);
    if (path === "/") return fallback();
    const real = inside ? join(folder(share.path), path.slice(1)) : path;
    const name = base(path), ext = extension(name);
    const kind = kindOf(v.site, ext);
    const permanentView = served(kind.type);
    const can = share.permission !== "view_only";
    const direct = get("dl") === "1" ? "dl" : get("raw") === "1" ? "raw" : null;
    // Django writes the extension unescaped by escapejs, so an odd one can break the script.
    if (direct ? !can : !kind.page || !/^[\w+~-]*$/.test(ext)) return fallback();
    const siblings = !direct && inside && kind.type === "Image";
    const info = await open(share, "file", {
      path: inside ? path : "/", siblings, token: inside && direct === "dl" ? "download-link" : "view" });
    const temporary = `${v.root}/files/${info.token}/${pyQuote(name)}`, permanent = `${v.root}/f/${token}/`;

    if (direct) {
      if (!inside) {
        await count(token, "f");
        setCsrf(c, v.web, v.csrf); // ensure_csrf_cookie
      }
      if (inside || direct === "raw" || !permanentView) await audit(c, share, real);
      c.header("Vary", inside ? "Accept-Language, Cookie" : "Cookie, Accept-Language");
      return redirect(c, direct === "dl" && !inside ? permanent : temporary);
    }

    if (!Number.isSafeInteger(info.size) || info.size < 0) return fallback();
    const err = kind.err![info.size > v.site.previewMax ? 1 : 0];
    const images = siblings && !err ? info.entries.filter(e => !e.dir && v.site.kinds[extension(e.name)]?.type === "Image")
      .map(e => e.name).sort((a, b) => codePointCompare(a.toLowerCase(), b.toLowerCase())) : [];
    const index = images.indexOf(name);
    if (images.length > 1 && index < 0) return fallback();
    const parent = path.slice(0, path.lastIndexOf("/") + 1);
    const near = (i: number) => images[i] === undefined ? "" : parent + images[i];
    const hidden = !!err && !can;
    const dot = name.lastIndexOf(".");
    const icon = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    const html = await render(c, v, share, `${kind.type} ${can} ${inside}`.toLowerCase(), {
      path, name, ext, err, size: String(info.size), head: info.head, modified: info.mtime === undefined ? "" : isoTime(info.mtime),
      raw: hidden ? "" : permanentView && !inside ? permanent : temporary, download: hidden ? "" : permanent,
      icon: "256/" + v.site.icons[Object.hasOwn(v.site.icons, icon) ? icon : "default"],
      prev: near(index - 1), next: near(index + 1),
      crumbs: crumbs(v.site.crumb, path, share.path === "/" ? info.name : base(share.path.slice(0, -1))) });
    if (!inside) await count(token, "f");
    if (!err && (inside || !permanentView)) await audit(c, share, real);
    return page(c, v, html);
  };
  app.get(`/f/${TOKEN}/`, file("f"));
  app.get(`/d/${TOKEN}/files/`, file("d"));

  const API = "/api/v2.1/";
  // ShareLinkDirents
  app.get(`${API}share-links/${TOKEN}/dirents/`, async c => {
    const { limited, site, settings } = await api(c);
    if (limited) return limited;
    const get = query(c, ["path", "thumbnail_size"]);
    const token = c.req.param("token");
    const size = get("thumbnail_size") ?? String(site.thumbnailSizes.list);
    const asked = get("path") ?? "/";
    if (!/^[1-9]\d{0,4}$/.test(size) || !asked) return fallback();
    const share = await link(token, "d");
    const { entries } = await open(share, "list", { path: "/" + strip(asked) });
    const real = folder(join(folder(share.path), strip(asked)));
    if (entries.some(e => !Number.isInteger(e.mtime) || e.mtime < 0 || e.mtime > 2147483647)) return fallback();
    const tags = await folderTags(sql, share.repo_id, real.slice(0, -1) || "/");
    const images = entries.filter(e => !e.dir && site.thumbnailTypes.includes(site.kinds[extension(e.name)]?.type));
    const dir = settings.thumbnails.replace(/[^/]+$/, size);
    const exist = images.length ? await rpc<boolean[]>("files", share.username, { files: images.map(e => `${dir}/${e.id}`) }) : [];
    const thumbnails = new Set(images.filter((_, i) => exist[i]));
    return reply(c, { dirent_list: entries.map(e => {
      const path = join(asked, e.name), common = { size: e.size, last_modified: isoTime(e.mtime), is_dir: e.dir };
      if (e.dir) return { ...common, folder_path: folder(path), folder_name: e.name };
      return { ...common, file_path: "/" + strip(path), file_name: e.name,
        ...(thumbnails.has(e) ? { encoded_thumbnail_src: pyQuote(`thumbnail/${token}/${size}/${path.replace(/^\/+/, "")}`) } : {}),
        ...(tags.has(e.name) ? { file_tags: tags.get(e.name) } : {}) };
    }), dir_path: real });
  });

  // ShareLinkRepoTags, which every folder page asks for. Libraries that use tags stay in Seahub.
  app.get(`${API}share-links/${TOKEN}/repo-tags/`, async c => {
    const { limited } = await api(c);
    if (limited) return limited;
    query(c, []);
    const share = await link(c.req.param("token"), "d");
    await open(share, "page");
    const used = await sql`SELECT 1 FROM repo_tags_repotags t JOIN file_tags_filetags f ON f.repo_tag_id=t.id
      WHERE t.repo_id=${share.repo_id} LIMIT 1`;
    return used.length ? fallback() : reply(c, { repo_tags: [] });
  });

  // ShareLinkUpload and UploadLinkUpload: the file server address for one folder.
  app.get(`${API}share-links/${TOKEN}/upload/`, async c => {
    const { limited, root } = await api(c);
    if (limited) return limited;
    const asked = query(c, ["path"])("path") ?? "/";
    const share = await link(c.req.param("token"), "d");
    if (share.permission !== "view_download_upload") return fallback();
    const { token } = await open(share, "page", { path: "/" + strip(asked), token: "upload-link" });
    return reply(c, { upload_link: `${root}/upload-api/${token}` });
  });
  app.get(`${API}upload-links/${TOKEN}/upload/`, async c => {
    const { limited, root } = await api(c, anonThrottled);
    if (limited) return limited;
    query(c, []);
    const { token } = await open(await link(c.req.param("token"), "u"), "page", { token: "upload-link" });
    return reply(c, { upload_link: `${root}/upload-api/${token}` });
  });

  // InternalCheckShareLinkAccess for the file server's /f/{token}/. nginx does not route this path and
  // adds X-Forwarded-For to everything it proxies.
  app.get(`/link/${TOKEN}`, async c => {
    if (c.req.header("X-Forwarded-For")) return fallback();
    const { site } = await visitor(c);
    if (userThrottled(c, "127.0.0.1")) return fallback();
    const share = await link(c.req.param("token"), "f");
    if (share.permission === "view_only" && !served(kindOf(site, extension(base(share.path))).type)) return fallback();
    return c.json({ User: share.username, Repo: share.repo_id, Path: "/" + strip(share.path) });
  });

  publicZipRoutes(app, { api, link, reply });
  app.all("*", fallback);
  app.notFound(fallback); // "*" does not match a name with a line separator, U+2028.
  app.onError((err, c) => {
    // Never the message: it can hold a path.
    if (err instanceof Fallback) return new Response(null, { status: 418 });
    if (!(err instanceof WriteFailed)) console.warn("public link unavailable", (err as { code?: string }).code ?? err.name);
    return c.text("Internal Server Error", 500);
  });
  return app;
}
