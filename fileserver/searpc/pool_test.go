package searpc

import (
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// serve answers every request on every connection until the returned stop
// function closes the listener and all connections, like a server restart.
func serve(t *testing.T, path string) func() {
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	conns := make(chan net.Conn, 16)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			conns <- conn
			go func() {
				size := make([]byte, 4)
				for {
					if _, err := io.ReadFull(conn, size); err != nil {
						return
					}
					io.CopyN(io.Discard, conn, int64(binary.LittleEndian.Uint32(size)))
					body := []byte(`{"ret":"ok"}`)
					reply := binary.LittleEndian.AppendUint32(nil, uint32(len(body)))
					conn.Write(append(reply, body...))
				}
			}()
		}
	}()
	return func() {
		listener.Close()
		for len(conns) > 0 {
			(<-conns).Close()
		}
	}
}

func TestPoolSurvivesServerRestart(t *testing.T) {
	// The path of t.TempDir() can exceed the length limit of a socket.
	dir, err := os.MkdirTemp("", "rpc")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "s")
	c := Init(path, "test", 2)
	call := func() {
		t.Helper()
		if ret, err := c.Call("ping"); err != nil || ret != "ok" {
			t.Fatalf("call returned %v, %v", ret, err)
		}
	}

	stop := serve(t, path)
	call()
	call()
	if len(c.pool) != 1 {
		t.Fatalf("expected one pooled connection, got %d", len(c.pool))
	}
	stop()

	if _, err := c.Call("ping"); err == nil {
		t.Fatal("call without a server succeeded")
	}

	stop = serve(t, path)
	call()
	stop()
	stop = serve(t, path)
	defer stop()
	call()
}

func TestCallTimesOut(t *testing.T) {
	dir, err := os.MkdirTemp("", "rpc")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "s")
	// Connections are queued but never answered, like with a stuck server.
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	defer func(d time.Duration) { callTimeout = d }(callTimeout)
	callTimeout = 100 * time.Millisecond
	c := Init(path, "test", 2)
	if _, err := c.Call("ping"); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("expected a timeout, got %v", err)
	}
	if len(c.pool) != 0 {
		t.Fatal("a timed out connection was pooled")
	}
}
