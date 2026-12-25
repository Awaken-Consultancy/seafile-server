package main

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf8"

	"github.com/haiwen/seafile-server/fileserver/blockmgr"
	"github.com/haiwen/seafile-server/fileserver/fsmgr"
	"github.com/haiwen/seafile-server/fileserver/workerpool"
)

func TestAddNewEntriesKeepsDirectoryOnReplace(t *testing.T) {
	dir := fsmgr.NewDirent("d1", "docs", syscall.S_IFDIR, 1, "u", 0)
	old := fsmgr.NewDirent("f0", "notes.txt", syscall.S_IFREG|0644, 1, "u", 1)
	dents := []*fsmgr.SeafDirent{dir, old}
	newDents := []*fsmgr.SeafDirent{
		fsmgr.NewDirent("f1", "docs", syscall.S_IFREG|0644, 2, "u", 1),
		fsmgr.NewDirent("f2", "notes.txt", syscall.S_IFREG|0644, 2, "u", 1),
	}
	var names []string
	if err := addNewEntries(nil, "u", &dents, newDents, true, &names); err != nil {
		t.Fatal(err)
	}
	got := map[string]*fsmgr.SeafDirent{}
	for _, d := range dents {
		got[d.Name] = d
	}
	if d := got["docs"]; d == nil || !fsmgr.IsDir(d.Mode) {
		t.Fatalf("directory docs was replaced: %+v", d)
	}
	if got["docs (1)"] == nil {
		t.Fatalf("file docs not stored beside the directory: %v", names)
	}
	if d := got["notes.txt"]; d == nil || d.ID != "f2" || len(dents) != 3 {
		t.Fatalf("regular file not replaced: %+v (%d entries)", d, len(dents))
	}

	// A directory may still replace a directory (copy/move with replace).
	names = nil
	newDir := []*fsmgr.SeafDirent{fsmgr.NewDirent("d2", "docs", syscall.S_IFDIR, 3, "u", 0)}
	if err := addNewEntries(nil, "u", &dents, newDir, true, &names); err != nil {
		t.Fatal(err)
	}
	if len(dents) != 3 || names[0] != "docs" {
		t.Fatalf("directory not replaced by directory: %v", names)
	}
}

func TestAddNewEntriesKeepsBatch(t *testing.T) {
	const file, dir = syscall.S_IFREG | 0644, syscall.S_IFDIR | 0644
	for _, tc := range []struct {
		name     string
		existing map[string]uint32
		incoming []string
		replace  bool
		want     []string
	}{
		{"generated first", map[string]uint32{"docs": dir}, []string{"docs", "docs (1)"}, true, []string{"docs (2)", "docs (1)"}},
		{"explicit first", map[string]uint32{"docs": dir}, []string{"docs (1)", "docs"}, true, []string{"docs (1)", "docs (2)"}},
		{"replaced suffix", map[string]uint32{"docs": dir, "docs (1)": file}, []string{"docs", "docs (1)"}, true, []string{"docs (2)", "docs (1)"}},
		{"replaced suffix first", map[string]uint32{"docs": dir, "docs (1)": file}, []string{"docs (1)", "docs"}, true, []string{"docs (1)", "docs (2)"}},
		{"same name twice", map[string]uint32{"a.txt": file}, []string{"a.txt", "a.txt"}, true, []string{"a.txt", "a (1).txt"}},
		{"no replace", map[string]uint32{"a.txt": file}, []string{"a.txt", "a (1).txt"}, false, []string{"a (2).txt", "a (1).txt"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dents, incoming []*fsmgr.SeafDirent
			ids := map[string]string{}
			for name, mode := range tc.existing {
				dents = append(dents, fsmgr.NewDirent("old "+name, name, mode, 1, "u", 1))
				ids[name] = "old " + name
			}
			for i, name := range tc.incoming {
				incoming = append(incoming, fsmgr.NewDirent(fmt.Sprint("new ", i), name, file, 1, "u", 1))
				ids[tc.want[i]] = fmt.Sprint("new ", i)
			}
			var names []string
			if err := addNewEntries(nil, "u", &dents, incoming, tc.replace, &names); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(names, tc.want) || len(dents) != len(ids) {
				t.Fatalf("got names %q and %d entries, want %q and %d", names, len(dents), tc.want, len(ids))
			}
			for _, dent := range dents {
				if dent.ID != ids[dent.Name] {
					t.Errorf("%q is %q, want %q", dent.Name, dent.ID, ids[dent.Name])
				}
			}
		})
	}
}

func TestGenUniqueNameLength(t *testing.T) {
	for _, name := range []string{
		"a.txt",
		"a.",
		".bashrc",
		strings.Repeat("a", 255),
		strings.Repeat("a", 251) + ".txt",
		strings.Repeat("é", 125) + ".text",
		strings.Repeat("文", 85),
		strings.Repeat("😀", 62) + "a.html",
		"文." + strings.Repeat("x", 251),
		"." + strings.Repeat("文", 84),
	} {
		taken := map[string]bool{name: true}
		for i := 1; i <= 12; i++ {
			got := genUniqueName(name, taken)
			if got == "" || taken[got] || len(got) > 255 || !utf8.ValidString(got) {
				t.Fatalf("%q number %d: got %q with %d bytes", name, i, got, len(got))
			}
			taken[got] = true
		}
	}
	for name, want := range map[string]string{
		"a.tar.gz":                      "a.tar (1).gz",
		"noext":                         "noext (1)",
		strings.Repeat("文", 84) + ".md": strings.Repeat("文", 82) + " (1).md",
	} {
		if got := genUniqueName(name, map[string]bool{name: true}); got != want {
			t.Errorf("%q: got %q, want %q", name, got, want)
		}
	}
}

// post sends a multipart form through the router. A content range makes content a part of the file.
func post(t *testing.T, url string, fields map[string]string, content, contentRange string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for name, value := range fields {
		form.WriteField(name, value)
	}
	if content != "" {
		part, err := form.CreateFormFile("file", "test.txt")
		if err != nil {
			t.Fatal(err)
		}
		part.Write([]byte(content))
	}
	form.Close()
	r := httptest.NewRequest("POST", url, &body)
	r.Header.Set("Content-Type", form.FormDataContentType())
	if contentRange != "" {
		r.Header.Set("Content-Range", contentRange)
		r.Header.Set("Content-Disposition", "attachment; filename=test.txt")
	}
	rsp := httptest.NewRecorder()
	newHTTPRouter().ServeHTTP(rsp, r)
	return rsp
}

const testToken = "11111111-1111-4111-8111-111111111111"

func (b *fakeBackend) allow(repoID, op, obj string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.tokens[testToken] = map[string]string{"repo-id": repoID, "op": op, "obj-id": obj, "username": "u"}
}

func TestRangedUploadLength(t *testing.T) {
	for _, op := range []string{"upload", "update"} {
		t.Run(op, func(t *testing.T) {
			b := newFakeBackend(t)
			old, err := fsmgr.NewSeafile(1, 3, []string{"a9993e364706816aba3e25717850c26c9cd0d89d"})
			if err != nil {
				t.Fatal(err)
			}
			b.commit(testOriginID, testDir(t, map[string]string{"test.txt": old.FileID}))
			b.allow(testOriginID, op, `{"parent_dir": "/"}`)
			send := func(content, contentRange string, code int) string {
				t.Helper()
				rsp := post(t, "/"+op+"-api/"+testToken,
					map[string]string{"parent_dir": "/", "target_file": "/test.txt", "replace": "1"}, content, contentRange)
				if rsp.Code != code {
					t.Fatalf("%s returned %d %s, want %d", contentRange, rsp.Code, rsp.Body, code)
				}
				return rsp.Body.String()
			}
			offset := func(want string) {
				t.Helper()
				if got, err := os.ReadFile(b.tmpFiles["/test.txt"]); err != nil || string(got) != want {
					t.Fatalf("temp file has %q, %v, want %q", got, err, want)
				}
				if b.id(testOriginID, "/test.txt") != old.FileID {
					t.Fatal("the previous file was replaced by an incomplete one")
				}
			}

			// Clients need the offset error to know they must resynchronize,
			// even when the body also has the wrong length.
			badOffset := func() {
				t.Helper()
				body := send("def", "bytes 4-5/6", http.StatusBadRequest)
				if !strings.Contains(body, "Upload offset is invalid") {
					t.Fatalf("unexpected offset error: %s", body)
				}
			}
			badOffset()
			send("ab", "bytes 0-2/6", http.StatusBadRequest)
			if len(b.tmpFiles) != 0 {
				t.Fatal("a rejected first chunk left a temp file")
			}
			send("abc", "bytes 0-2/6", http.StatusOK)
			badOffset()
			offset("abc")
			for _, content := range []string{"d", "defg"} {
				send(content, "bytes 3-5/6", http.StatusBadRequest)
				offset("abc")
			}
			send("def", "bytes 3-5/*", http.StatusBadRequest)
			offset("abc")
			send("def", "bytes 3-5/6", http.StatusOK)

			file, err := fsmgr.GetSeafile(testOriginID, b.id(testOriginID, "/test.txt"))
			if err != nil {
				t.Fatal(err)
			}
			var content bytes.Buffer
			if err := blockmgr.Read(testOriginID, file.BlkIDs[0], &content); err != nil || content.String() != "abcdef" {
				t.Fatalf("stored %q, %v", content.String(), err)
			}
			if len(b.tmpFiles) != 0 {
				t.Fatal("the finished upload left a temp file record")
			}
		})
	}
}

func TestCommitBlocksToVirtualRepo(t *testing.T) {
	sum := sha1.Sum([]byte("abc"))
	block := hex.EncodeToString(sum[:])
	for _, tc := range []struct {
		op, obj string
		fields  map[string]string
	}{
		{"upload-blks-api", `{"parent_dir": "/"}`, map[string]string{"parent_dir": "/", "file_name": "test.txt", "replace": "1"}},
		{"update-blks-api", `{"parent_dir": "/"}`, map[string]string{"target_file": "/test.txt"}},
		{"update-blks-api", "dummy", map[string]string{"target_file": "/test.txt"}},
	} {
		t.Run(tc.op+" "+tc.obj, func(t *testing.T) {
			b := newFakeBackend(t)
			shared := testDir(t, map[string]string{"test.txt": fsmgr.EmptySha1})
			b.commit(testOriginID, testDir(t, map[string]string{"shared/": shared}))
			b.share("/shared")
			if err := blockmgr.Write(testOriginID, block, strings.NewReader("abc")); err != nil {
				t.Fatal(err)
			}
			b.allow(testVirtualID, tc.op, tc.obj)

			tc.fields["file_size"] = "3"
			tc.fields["blockids"] = `["` + block + `"]`
			url := "/" + tc.op + "/" + testToken
			if rsp := post(t, url, tc.fields, "", ""); rsp.Code != http.StatusBadRequest {
				t.Fatalf("a request without commitonly returned %d", rsp.Code)
			}
			rsp := post(t, url+"?commitonly=true", tc.fields, "", "")
			id := b.id(testVirtualID, "/test.txt")
			if rsp.Code != http.StatusOK || strings.Trim(rsp.Body.String(), `"`) != id {
				t.Fatalf("got %d %s, the file is %s", rsp.Code, rsp.Body, id)
			}
			if file, err := fsmgr.GetSeafile(testOriginID, id); err != nil || !slices.Equal(file.BlkIDs, []string{block}) {
				t.Fatalf("the file cannot be read from the origin store: %v", err)
			}

			// No other write follows, so this commit alone must update the origin and both sizes.
			deadline := time.Now().Add(10 * time.Second)
			for b.id(testOriginID, "/shared/test.txt") != id || !b.sizeIsCurrent(testOriginID) || !b.sizeIsCurrent(testVirtualID) {
				if time.Now().After(deadline) {
					t.Fatal("the origin or a size is outdated")
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

func TestUpdateBlocksChecks(t *testing.T) {
	b := newFakeBackend(t)
	b.commit(testOriginID, testDir(t, map[string]string{"dir/": fsmgr.EmptySha1}))
	fields := func(target, size, blocks string) map[string]string {
		return map[string]string{"target_file": target, "file_size": size, "blockids": blocks}
	}
	for _, tc := range []struct {
		name, op string
		fields   map[string]string
		code     int
	}{
		{"other operation", "upload-blks-api", fields("/dir/a", "0", "[]"), http.StatusForbidden},
		{"other folder", "update-blks-api", fields("/a", "0", "[]"), http.StatusForbidden},
		{"no target", "update-blks-api", fields("", "0", "[]"), http.StatusBadRequest},
		{"negative size", "update-blks-api", fields("/dir/a", "-1", "[]"), http.StatusBadRequest},
		{"no blocks", "update-blks-api", fields("/dir/a", "0", ""), http.StatusBadRequest},
		{"bad block", "update-blks-api", fields("/dir/a", "1", `["../x"]`), http.StatusBadRequest},
		{"long name", "update-blks-api", fields("/dir/"+strings.Repeat("a", 256), "0", "[]"), http.StatusBadRequest},
		{"new file", "update-blks-api", fields("/dir/a", "0", "[]"), http.StatusOK},
	} {
		b.allow(testOriginID, tc.op, `{"parent_dir": "/dir"}`)
		if rsp := post(t, "/update-blks-api/"+testToken+"?commitonly=true", tc.fields, "", ""); rsp.Code != tc.code {
			t.Errorf("%s: got %d %s, want %d", tc.name, rsp.Code, rsp.Body, tc.code)
		}
	}
}

func TestUploadConflictRetriesEnd(t *testing.T) {
	b := newFakeBackend(t)
	root := testDir(t, map[string]string{"a": fsmgr.EmptySha1})
	b.commit(testOriginID, root)
	b.headMoves = true
	// The bubble's clock skips the delays between the retries.
	synctest.Test(t, func(t *testing.T) {
		defer func(pool *workerpool.WorkPool) { indexFilePool = pool }(indexFilePool)
		indexFilePool = workerpool.CreateWorkerPool(indexFileWorker, 1)
		defer indexFilePool.Shutdown()

		fsm := &recvData{rstart: -1, fileNames: []string{"b"}, fileHeaders: []*multipart.FileHeader{{}}}
		err := postMultiFiles(httptest.NewRecorder(), httptest.NewRequest("POST", "/", nil),
			testOriginID, "/", "u", fsm, false, []int64{0}, false)
		if err == nil || err.Code != http.StatusConflict {
			t.Fatalf("got %+v, want a conflict", err)
		}
	})
	if b.branchReads != maxCommitRetries+1 {
		t.Fatalf("tried %d times", b.branchReads)
	}
}
