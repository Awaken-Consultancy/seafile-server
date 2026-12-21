package objstore

import (
	"bytes"
	"io"
	"testing"
)

func TestRange(t *testing.T) {
	s := New("", t.TempDir(), "blocks")
	if err := s.Write(repoID, objID, bytes.NewBufferString("abcdef"), false); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		pos, n int64
		want   string
		err    error
	}{{0, 1, "a", nil}, {2, 3, "cde", nil}, {5, 1, "f", nil}, {5, 2, "f", io.EOF}} {
		var buf bytes.Buffer
		err := s.ReadRange(repoID, objID, &buf, tc.pos, tc.n)
		if err != tc.err || buf.String() != tc.want {
			t.Errorf("%+v: got %q, %v", tc, buf.String(), err)
		}
	}
}

func BenchmarkRange(b *testing.B) {
	s := New("", b.TempDir(), "blocks")
	if err := s.Write(repoID, objID, bytes.NewReader(make([]byte, 8<<20)), false); err != nil {
		b.Fatal(err)
	}
	b.Run("buffer", func(b *testing.B) {
		for b.Loop() {
			var buf bytes.Buffer
			if err := s.Read(repoID, objID, &buf); err != nil {
				b.Fatal(err)
			}
			io.Discard.Write(buf.Bytes()[1<<20 : 2<<20])
		}
	})
	b.Run("stream", func(b *testing.B) {
		for b.Loop() {
			if err := s.ReadRange(repoID, objID, io.Discard, 1<<20, 1<<20); err != nil {
				b.Fatal(err)
			}
		}
	})
}
