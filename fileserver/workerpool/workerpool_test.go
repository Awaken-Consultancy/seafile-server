package workerpool

import (
	"testing"
	"time"
)

func TestWorkerSurvivesPanic(t *testing.T) {
	done := make(chan bool, 1)
	pool := CreateWorkerPool(func(args ...interface{}) error {
		if args[0] == "panic" {
			panic("test")
		}
		done <- true
		return nil
	}, 1)
	defer pool.Shutdown()

	pool.AddTask("panic")
	pool.AddTask("work")
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the task after a panic never ran")
	}
}
