package option

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCacheCap(t *testing.T) {
	dir := t.TempDir()
	for _, tc := range []struct {
		config, cap string
		want        int64
	}{
		{"[fileserver]", "", 1024},
		{"[fileserver]", "64", 16},
		{"[general]", "64", 16},
		{"[fileserver]\nfs_cache_limit=32", "64", 8},
		{"[fileserver]", "0", 1024},
		{"[fileserver]", "-1", 1024},
		{"[fileserver]", "abc", 1024},
		{"[fileserver]", " 64", 1024},
		{"[fileserver]", "9999999999999", 1024},
	} {
		t.Setenv("SEAFILE_GO_FS_CACHE_MAX_MB", tc.cap)
		if err := os.WriteFile(filepath.Join(dir, "seafile.conf"), []byte(tc.config), 0600); err != nil {
			t.Fatal(err)
		}
		LoadFileServerOptions(dir)
		if FsCacheLimit != tc.want<<20 {
			t.Errorf("%+v: got %d", tc, FsCacheLimit)
		}
	}
}
