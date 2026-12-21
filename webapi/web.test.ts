import { expect, test } from "bun:test";
import { cookies, decodeSession, escapejs, handheld, maskCsrf } from "./web";

// A real Django 5.2 session row and SECRET_KEY from a disposable test container.
const secret = "i=p0%1gifp9m)^(b_1gnd38y%hg2)h43wp=6@e3i35fa6%2v*m";
const data = ".eJxVjEFuwyAQAP_COUUBm-DklPQjqwXWMorBltfUrqr-vViRIvU6mpkfsVCi5GiBROLW48h0EoBlHaBwpRkPLjCkmD82clrjnXZM80gy5i8cYxD_Aof-STmArhUTDsVJh0wSvZ9KXlk-qvr5kmo5I_M2LQGYmOOU4Q0G5AGe9F0_jenQ2At2fW_9xRikptFt6zUZq6w6PlzCBLTPcSFYWdyUvdrOtqrR0mh9Vtf29w9C4VCO:1xffJk:vzbtbcHH6kk8dpS5M14nXlNIcZRLAGmmhKfrb9IA6Tg";

test("decode a signed Django session and reject tampering", () => {
  const session = decodeSession(data, secret)!;
  expect(session._auth_user_name).toBe("admin-web22a@example.invalid");
  expect(session.password_session_password_hash_key).toBe("358a576a8ff7c655ae33244c2e57171d");
  expect(decodeSession(data, secret + "x")).toBeNull();
  expect(decodeSession(data.replace(":1xffJk:", ":1xffJl:"), secret)).toBeNull();
  expect(decodeSession("garbage", secret)).toBeNull();
});

test("CSRF mask round-trips like Django's _unmask_cipher_token", () => {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const secretToken = "31FuPnVLfzYi8vRGM5BPNqIJl3HzZ4Fl";
  const token = maskCsrf(secretToken);
  expect(token).toMatch(/^[A-Za-z0-9]{64}$/);
  const unmasked = [...token.slice(32)].map((ch, i) =>
    chars[(chars.indexOf(ch) - chars.indexOf(token[i]) + 62) % 62]).join("");
  expect(unmasked).toBe(secretToken);
});

test("escapejs, cookie parsing and user agent classes match Django/Seahub", () => {
  expect(escapejs(`admin-web22a@x.invalid<'"&=;\`\\\n\u2028`)).toBe(
    "admin\\u002Dweb22a@x.invalid\\u003C\\u0027\\u0022\\u0026\\u003D\\u003B\\u0060\\u005C\\u000A\\u2028");
  const jar = cookies("a=1; sessionid=abc ; flag; a=2");
  expect([jar.get("a"), jar.get("sessionid"), jar.get("")]).toEqual(["2", "abc", "flag"]);
  expect(handheld("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36")).toBe(false);
  expect(handheld("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148")).toBe(true);
  expect(handheld("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)")).toBe(true);
  expect(handheld("Mozilla/5.0 (Linux; Android 14; Tab)")).toBe(true);
  expect(handheld("Nokia6300/2.0")).toBe(true);
  expect(handheld(undefined)).toBe(false);
});
