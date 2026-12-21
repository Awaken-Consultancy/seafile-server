package main

import "testing"

func TestPySplitext(t *testing.T) {
	for name, want := range map[string][2]string{
		"a.txt": {"a", ".txt"}, "a.tar.gz": {"a.tar", ".gz"}, ".bashrc": {".bashrc", ""},
		"..a": {"..a", ""}, "..a.b": {"..a", ".b"}, "noext": {"noext", ""}, "a.": {"a", "."},
	} {
		if b, e := pySplitext(name); b != want[0] || e != want[1] {
			t.Errorf("%q: got %q %q", name, b, e)
		}
	}
}
