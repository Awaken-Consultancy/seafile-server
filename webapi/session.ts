import type { SQL } from "bun";
import { createHash, createHmac, randomInt } from "node:crypto";
import { sameConstance, type Web } from "./web";
import { fallback, WriteFailed } from "./writes";

export type SessionPolicy = {
  age: number; rememberAge: number; sudo: boolean; secure: boolean; sameSite: "Strict" | "Lax" | "None";
};

const ccnet = process.env.SEAFILE_MYSQL_DB_CCNET_DB_NAME || "ccnet_db";
const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function timestamp(value: number) {
  let result = "";
  do {
    result = digits[value % 62] + result;
    value = Math.floor(value / 62);
  } while (value);
  return result;
}

// Django's TimestampSigner accepts uncompressed JSON. No password or raw
// credential is serialized into the session.
function encode(data: object, secret: string, now: number) {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url") + ":" + timestamp(Math.floor(now));
  const key = createHash("sha256").update("django.contrib.sessions.SessionStoresigner" + secret).digest();
  return payload + ":" + createHmac("sha256", key).update(payload).digest("base64url");
}

// passwd is the encoded EmailUser.passwd observed BEFORE the caller validated
// the password. A concurrent password reset must invalidate the login.
export async function createSession(sql: SQL, web: Web, policy: SessionPolicy, user: string,
    passwd: string, ip: string, remember: boolean): Promise<{ cookie: string }> {
  if (!web.ready || web.sessionCookie !== "sessionid" || !passwd || passwd === "!" ||
      !/^[\x21-\x7e]{1,255}$/.test(user)) return fallback();
  const id = Array.from({ length: 32 }, () => randomInt(36).toString(36)).join("");
  const age = remember ? policy.rememberAge : policy.age;
  let writing = false;
  try {
    return await sql.begin(async tx => {
      const [row] = await tx`SELECT email, passwd, is_active, is_staff FROM ${tx(ccnet)}.EmailUser
        WHERE email=${user} FOR UPDATE`;
      if (!row || row.email !== user || Number(row.is_active) !== 1 || row.passwd !== passwd ||
          (await tx`SELECT 1 FROM ${tx(ccnet)}.UserRole WHERE email=${user} FOR UPDATE`).length ||
          (await tx`SELECT 1 FROM ${tx(ccnet)}.OrgUser WHERE email=${user} FOR UPDATE`).length ||
          (await tx`SELECT 1 FROM options_useroptions WHERE email=${user}
            AND option_key='force_passwd_change' AND option_val='1' FOR UPDATE`).length ||
          !await sameConstance(tx, web)) return fallback();
      const previous = await tx`SELECT id FROM base_userlastlogin WHERE username=${user} LIMIT 2 FOR UPDATE`;
      if (previous.length > 1) return fallback();
      const now = Date.now() / 1000;
      const md5 = (s: string) => createHash("md5").update(s).digest("hex");
      const data = encode({
        remember_me: remember,
        _auth_user_name: user,
        _auth_user_backend_2: "seahub.base.accounts.AuthBackend",
        ...(remember ? { _session_expiry: age } : {}),
        ...(policy.sudo && Number(row.is_staff) === 1 ? { sudo_expire_ts: now + 7200 } : {}),
        password_session_password_hash_key: md5(md5(passwd) + web.secret),
      }, web.secret, now);
      const expires = new Date((now + age) * 1000).toUTCString();
      const cookie = `sessionid=${id}; expires=${expires}; HttpOnly; Max-Age=${age}; Path=/; SameSite=${policy.sameSite}` +
        (policy.secure ? "; Secure" : "");
      writing = true;
      await tx`INSERT INTO django_session (session_key, session_data, expire_date)
        VALUES (${id}, ${data}, TIMESTAMPADD(SECOND, ${age}, UTC_TIMESTAMP(6)))`;
      if (previous.length) {
        await tx`UPDATE base_userlastlogin SET last_login=UTC_TIMESTAMP(6) WHERE id=${previous[0].id}`;
      } else {
        await tx`INSERT INTO base_userlastlogin (username, last_login) VALUES (${user}, UTC_TIMESTAMP(6))`;
      }
      await tx`INSERT INTO sysadmin_extra_userloginlog (username, login_ip, login_date, login_success)
        VALUES (${user}, ${ip}, UTC_TIMESTAMP(6), 1)`;
      return { cookie };
    });
  } catch (err) {
    if (writing) throw new WriteFailed();
    throw err;
  }
}
