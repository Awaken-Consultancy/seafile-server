import type { Context, Hono } from "hono";
import type { SQL } from "bun";
import { rpc } from "./native";
import { REPO, WriteFailed, downloadInfo, english, fallback, form, query, type RepoInfo } from "./writes";

// Creating and deleting libraries. Go checks and changes the library, then the
// signal receivers of Seahub are repeated here in one transaction.
type Settings = {
  checkOverrides: boolean; encryptedLibraries: boolean; encryptedKey: string; libraryVersion: number;
  libraries?: { create: boolean; delete: boolean; createRoles: Record<string, boolean> };
};
export type Helpers = {
  guard: (c: Context, sessions?: boolean) => Promise<{ user: string; settings: unknown }>;
  reply: (c: Context, body: unknown) => Response;
  call: <T>(op: string, user: string, args: object) => Promise<T>;
};

// Python json.dumps of a string.
export function pyJson(s: string) {
  return JSON.stringify(s).replace(/[^ -~]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

// seafevents save_user_activity. A new library has no other users yet, and a
// deleted one has lost its shares before Seahub looks for them.
async function activity(tx: SQL, op: "create" | "delete", user: string, repo: string, name: string) {
  const now = new Date().toISOString().slice(0, 23).replace("T", " ");
  await tx`INSERT INTO Activity (op_type, op_user, obj_type, timestamp, repo_id, path, detail)
    VALUES (${op}, ${user}, 'repo', ${now}, ${repo}, '/', ${`{"repo_name": ${pyJson(name)}}`})`;
  await tx`INSERT INTO UserActivity (username, activity_id, timestamp) VALUES (${user}, LAST_INSERT_ID(), ${now})`;
}

// The library has already changed, so any failure is final, as it is in Seahub.
export const finish = <T>(work: Promise<T>) => work.catch(err => {
  console.warn("library changed but its records failed", err.code ?? err.name);
  throw new WriteFailed();
});

export function reposRoutes(app: Hono, sql: SQL, { guard, reply, call }: Helpers) {
  // api2 Repos.post.
  app.post("/api2/repos/", async c => {
    const auth = await guard(c);
    const { user } = auth;
    const settings = auth.settings as Settings;
    query(c, []);
    if (!settings.libraries?.create || !english(c)) fallback();
    const data = await form(c, true);
    const name = data("name");
    if (!name || data("passwd") || data("library_template")) return fallback();
    const repo = data("repo_id");
    if (repo) {
      const version = data("enc_version") ?? "";
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(repo) || !/^[2-4]$/.test(version) ||
          Number(version) > settings.libraryVersion || !settings.encryptedLibraries) fallback();
      if (settings.checkOverrides &&
          (await sql`SELECT 1 FROM constance_config WHERE constance_key=${settings.encryptedKey} LIMIT 1`).length) fallback();
    }
    const info = await call<RepoInfo>("repo-create", user, {
      name, desc: data("desc") ?? "", roles: settings.libraries!.createRoles,
      ...(repo ? { repo, encVersion: Number(data("enc_version")), magic: data("magic"), randomKey: data("random_key"),
        salt: data("salt"), pwdHash: data("pwd_hash"), pwdHashAlgo: data("pwd_hash_algo"),
        pwdHashParams: data("pwd_hash_params") } : {}),
    });
    return finish((async () => {
      await sql.begin(tx => activity(tx, "create", user, info.repo.id, name));
      return reply(c, downloadInfo(user, info));
    })());
  });

  // api2 Repo.delete and v2.1 RepoView.delete.
  const remove = async (c: Context) => {
    const { user, settings } = await guard(c);
    query(c, []);
    if (!(settings as Settings).libraries?.delete) fallback();
    const repo = c.req.param("repo")!;
    const { name } = await call<{ name: string }>("repo-delete", user, { repo });
    await finish(sql.begin(async tx => {
      await activity(tx, "delete", user, repo, name);
      await tx`DELETE FROM share_orgfileshare WHERE file_share_id IN (SELECT id FROM share_fileshare WHERE repo_id=${repo})`;
      await tx`DELETE FROM share_fileshare WHERE repo_id=${repo}`;
      await tx`DELETE FROM share_uploadlinkshare WHERE repo_id=${repo}`;
      await tx`DELETE FROM share_extrasharepermission WHERE repo_id=${repo}`;
      await tx`DELETE FROM share_extragroupssharepermission WHERE repo_id=${repo}`;
      await tx`DELETE FROM custom_share_permission WHERE repo_id=${repo}`;
      await tx`DELETE FROM repo_auto_delete WHERE repo_id=${repo}`;
      await tx`DELETE FROM wiki_wiki WHERE repo_id=${repo}`;
    }));
    return reply(c, "success");
  };
  app.delete("/api2" + REPO, remove);
  app.delete("/api/v2.1" + REPO, remove);

  // api2 DefaultRepoView.get. Creating one copies the template library and stays in Seahub.
  app.get("/api2/default-repo/", async c => {
    const { user } = await guard(c, false);
    query(c, []);
    const rows = await sql`SELECT option_val FROM options_useroptions WHERE email=${user} AND option_key='default_repo' LIMIT 2`;
    if (rows.length > 1) fallback(); // Seahub removes the duplicates.
    const repo = rows[0]?.option_val as string | undefined;
    const exists = await rpc<boolean>("w/repo-exists", user, { repo });
    return reply(c, exists ? { exists, repo_id: repo } : { exists });
  });
}
