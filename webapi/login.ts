import type { Context } from "hono";
import { RedisClient, type SQL } from "bun";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { rpc } from "./native";
import { createSession } from "./session";
import { pyQuote, WriteFailed } from "./writes";
import { csrfAllows, readWeb, cookies, englishOnly, maskCsrf, newCsrf, sameConstance, setCsrf, viewport, type Web } from "./web";

export type LoginPage = {
  html: string; month: number; custom: Record<string, boolean>; limit: number; freeze: boolean;
};

let cache: RedisClient | undefined;
let host: string | undefined;

export function seahubCache(login: { cacheHost: string }) {
  if (!cache || host !== login.cacheHost) {
    const password = process.env.REDIS_PASSWORD;
    cache = new RedisClient(`redis://${password ? ":" + encodeURIComponent(password) + "@" : ""}${login.cacheHost}`,
      { connectionTimeout: 1000, maxRetries: 1 });
    host = login.cacheHost;
  }
  return cache;
}

// Branding can be updated independently of the settings table.
export async function sameBranding(custom: Record<string, boolean>) {
  for (const [path, existed] of Object.entries(custom)) {
    const exists = await stat(path).then(() => true, e => {
      if (e.code !== "ENOENT") throw e;
      return false;
    });
    if (exists !== existed) return false;
  }
  return true;
}

// The browser GET chooses the CAPTCHA by IP. Seahub enforces challenges
// and handles every login with outstanding counters.
async function needsCaptcha(c: Context, limit: number, names: string[] = []) {
  const ip = c.req.header("X-Forwarded-For")?.split(",")[0];
  if (!ip || !isIP(ip) || (process.env.CACHE_PROVIDER || "redis") !== "redis") return true;
  const settings = await Bun.file("/run/seafile-public/settings.json").json();
  const login = settings.nativeReads && settings.login;
  if (!login) return true;
  const keys = [ip, ...names].map(name => login.keyPrefix + pyQuote("UserLoginAttempt_" + name).slice(0, 200));
  const attempts = await seahubCache(login).send("MGET", keys) as (string | null)[];
  return attempts.some(value => value !== null && (!/^\d+$/.test(value) || Number(value) >= limit));
}

export async function loginPage(c: Context, sql: SQL, web: Web): Promise<Response> {
  const fallback = () => c.body(null, 418);
  const page = web.login;
  const agent = c.req.header("User-Agent");
  if (!page || !web.ready || !web.csrf || c.req.method !== "GET" ||
      c.req.header("Authorization") || agent?.includes(web.officeAgent) || !englishOnly(c, web) ||
      page.month !== new Date().getUTCMonth() + 1) return fallback();
  const query = new URL(c.req.url).searchParams;
  const next = query.get("next") || "/";
  if (query.size > 1 || (query.size && !query.has("next")) || !/^\/(?!\/)[a-zA-Z0-9_./~-]*$/.test(next)) return fallback();
  const jar = cookies(c.req.header("Cookie") || "");
  if ([...jar.keys()].some(k => k !== web.csrfCookie && k !== web.languageCookie)) return fallback();
  const csrf = jar.get(web.csrfCookie) ?? newCsrf();
  if (!/^[a-zA-Z0-9]{32}$/.test(csrf) || !await sameConstance(sql, web) ||
      (!page.freeze && await needsCaptcha(c, page.limit))) return fallback();
  if (!await sameBranding(page.custom)) return fallback();
  const html = page.html.replace("{{csrf}}", maskCsrf(csrf)).replace("{{next}}", next)
    .replace("{{viewport}}", viewport(agent, c.req.header("Accept")));
  setCsrf(c, web, csrf);
  c.header("Vary", "Cookie, Accept-Language");
  c.header("Content-Language", "en");
  c.header("Cache-Control", "max-age=0, no-cache, no-store, must-revalidate, private");
  c.header("Expires", new Date().toUTCString());
  c.header("X-Seafile-Backend", "hono");
  return c.body(html, 200, { "Content-Type": "text/html; charset=utf-8" });
}

// Only accept a new, anonymous form with no login failures. Seahub handles
// challenges, failed attempts, existing sessions and non-local authentication.
export async function loginPost(c: Context, sql: SQL) {
  const fallback = () => c.body(null, 418);
  const web = await readWeb();
  const query = new URL(c.req.url).searchParams;
  if (query.size > 1 || (query.size && !query.has("next"))) return fallback();
  const header = (name: string) => c.req.header(name);
  const host = header("Host"), proto = header("X-Forwarded-Proto");
  const ip = header("X-Forwarded-For")?.split(",")[0];
  if (!web?.ready || !web.session || !web.login || !web.csrf || !englishOnly(c, web) ||
      !host || !ip || !isIP(ip) || header("Authorization") || header("X-Forwarded-Ssl") ||
      header("X-Forwarded-Protocol") || (proto && proto !== "https") ||
      header("User-Agent")?.includes(web.officeAgent) ||
      !/^application\/x-www-form-urlencoded$/i.test(header("Content-Type") ?? "") ||
      !/^[1-9]\d{0,3}$/.test(header("Content-Length") ?? "")) return fallback();
  const jar = cookies(header("Cookie") ?? "");
  if ([...jar.keys()].some(k => k !== web.csrfCookie && k !== web.languageCookie)) return fallback();
  const form = new URLSearchParams(await c.req.text());
  if (new Set(form.keys()).size !== form.size || [...form.keys()].some(k =>
      !["login", "password", "next", "csrfmiddlewaretoken", "remember_me"].includes(k))) return fallback();
  const token = form.get("csrfmiddlewaretoken");
  if (!token || !csrfAllows(web, (proto ? "https://" : "http://") + host, header, token, true)) return fallback();
  const login = form.get("login") ?? "", password = form.get("password") ?? "";
  const next = form.get("next") || query.get("next") || "/";
  if (!/^[\x21-\x7e]{1,255}$/.test(login) || !password || password !== password.trim() ||
      /[\x00-\x1f\x7f-\x9f\ufeff\ufffd]/.test(password) || !/^\/(?!\/)[a-zA-Z0-9_./~-]*$/.test(next) ||
      !await sameConstance(sql, web)) return fallback();
  const ids = await sql`SELECT user FROM profile_profile WHERE login_id=${login} LIMIT 2`;
  const rows = ids.length ? ids : await sql`SELECT user FROM profile_profile WHERE contact_email=${login} LIMIT 2`;
  if (rows.length > 1) return fallback();
  const user = rows[0]?.user ?? login;
  const ccnet = process.env.SEAFILE_MYSQL_DB_CCNET_DB_NAME || "ccnet_db";
  const [account] = await sql`SELECT email, passwd FROM ${sql(ccnet)}.EmailUser WHERE email=${user} AND is_active=1`;
  if (!account || account.email !== user) return fallback();
  const [profile] = await sql`SELECT login_id FROM profile_profile WHERE user=${user}`;
  // Any outstanding counter requires Seahub's own counter updates on success.
  if (await needsCaptcha(c, 1, [login, user, ...(profile?.login_id ? [profile.login_id] : [])])) return fallback();
  const auth = await rpc<{ status: string; email: string; role: string }>("login", user, { username: user, password });
  if (auth.status !== "ok" || auth.email !== user || !["", "default"].includes(auth.role)) return fallback();
  let committed = false;
  try {
    const { cookie } = await createSession(sql, web, web.session, user, account.passwd, ip, form.get("remember_me") === "on");
    committed = true;
    c.header("Set-Cookie", cookie);
    c.header("Cache-Control", "max-age=0, no-cache, no-store, must-revalidate, private");
    c.header("Expires", new Date().toUTCString());
    c.header("Vary", "Cookie, Accept-Language");
    c.header("Content-Language", "en");
    c.header("X-Seafile-Backend", "hono");
    return c.redirect(next, 302);
  } catch (err) {
    if (committed || err instanceof WriteFailed) return new Response(null, { status: 500 });
    throw err;
  }
}
