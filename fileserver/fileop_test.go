package main

import (
	"syscall"
	"testing"

	"github.com/haiwen/seafile-server/fileserver/fsmgr"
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
