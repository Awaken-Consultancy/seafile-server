import { expect, test } from "bun:test";
import { crumbs, extension, fill, publicApp } from "./public";

const nasty = `</script><img src=x>'"&\u2028\n\\{{j_token}}{{csrf}}$&`;

test("placeholders are escaped for their context and never expanded twice", () => {
  const page = fill("<title>{{h_name}}</title><script>a='{{j_name}}'</script>{{csrf}}", { name: nasty, csrf: "C", token: "SECRET" });
  expect(page).toBe("<title>&lt;/script&gt;&lt;img src=x&gt;&#x27;&quot;&amp;\u2028\n\\{{j_token}}{{csrf}}$&amp;</title>" +
    "<script>a='\\u003C/script\\u003E\\u003Cimg src\\u003Dx\\u003E\\u0027\\u0022\\u0026\\u2028\\u000A\\u005C{{j_token}}{{csrf}}$\\u0026'</script>C");
  expect(() => fill("{{j_other}}", { name: "" })).toThrow();
  expect(() => fill("{{j_constructor}}", {})).toThrow();
});

test("extensions and breadcrumbs match os.path.splitext and gen_path_link", () => {
  expect(["a.PNG", "a.tar.gz", ".png", "..png", "a.", "a"].map(extension)).toEqual(["png", "gz", "", "", "", ""]);
  expect(crumbs("[{{j_crumb}}|{{j_crumbpath}}]", "/a/b.png", "Lib's")).toBe("[Lib\\u0027s|/][a|/a][b.png|/a/b.png]");
});

test("without exported settings every route falls back and nothing is queried", async () => {
  const sql = (() => { throw new Error("queried"); }) as never;
  const app = publicApp(sql);
  for (const path of ["/d/ab12/", "/d/ab12/files/?p=/a", "/f/ab12/?dl=1", "/u/d/ab12/", "/api/v2.1/share-links/ab12/dirents/",
    "/api/v2.1/upload-links/ab12/upload/", "/link/ab12", "/d/AB12/", "/other"]) {
    const response = await app.request(path, {}, { timeout() {} } as never);
    expect([path, response.status]).toEqual([path, 418]);
  }
});
