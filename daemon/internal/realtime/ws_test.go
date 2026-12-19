package realtime

import (
	"bufio"
	"bytes"
	"errors"
	"net"
	"testing"
	"time"
)

// pipePair returns a client-side and a server-side wsConn joined by net.Pipe.
func pipePair() (*wsConn, *wsConn) {
	a, b := net.Pipe()
	return &wsConn{nc: a, br: bufio.NewReader(a), isServer: false},
		&wsConn{nc: b, br: bufio.NewReader(b), isServer: true}
}

func TestWSMaskedTextRoundTrip(t *testing.T) {
	client, server := pipePair()
	done := make(chan []byte, 1)
	go func() {
		op, pay, err := server.ReadMessage()
		if err != nil || op != opText {
			done <- []byte("ERR")
			return
		}
		done <- pay
	}()
	if err := client.SendText("hello realtime"); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-done:
		if string(got) != "hello realtime" {
			t.Fatalf("round trip = %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timeout")
	}
}

func TestWSLongPayloadLengths(t *testing.T) {
	// Exercise the 126 (uint16) and 127 (uint64) length encodings.
	for _, size := range []int{200, 70000} {
		client, server := pipePair()
		payload := bytes.Repeat([]byte("x"), size)
		done := make(chan []byte, 1)
		go func() {
			_, pay, err := server.ReadMessage()
			if err != nil {
				done <- nil
				return
			}
			done <- pay
		}()
		if err := client.writeFrame(opText, payload, true); err != nil {
			t.Fatal(err)
		}
		select {
		case got := <-done:
			if !bytes.Equal(got, payload) {
				t.Fatalf("size %d: got %d bytes equal=%v", size, len(got), bytes.Equal(got, payload))
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("size %d: timeout", size)
		}
	}
}

func TestWSFragmentationAndPingPong(t *testing.T) {
	server, client := pipePair() // server reads, client replies to ping
	pongSeen := make(chan []byte, 1)
	go func() {
		for {
			_, op, pay, err := client.readFrame()
			if err != nil {
				return
			}
			if op == opPong {
				pongSeen <- pay
				return
			}
		}
	}()
	// net.Pipe is synchronous: writes run concurrently with the read below.
	go func() {
		_ = client.writeFrame(opText, []byte("frag"), false)
		_ = client.writeFrame(opPing, []byte("hb"), true)
		_ = client.writeFrame(opContinuation, []byte("-mented"), true)
	}()
	op, pay, err := server.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if op != opText || string(pay) != "frag-mented" {
		t.Fatalf("reassembled op=%d pay=%q", op, pay)
	}
	select {
	case pong := <-pongSeen:
		if string(pong) != "hb" {
			t.Fatalf("pong payload = %q", pong)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no pong observed")
	}
}

func TestWSCloseFrameSurfacesAsClosed(t *testing.T) {
	client, server := pipePair()
	go func() { _ = client.SendCloseFrame() }()
	if _, _, err := server.ReadMessage(); err == nil {
		t.Fatal("close frame: want error")
	} else if !errors.Is(err, ErrWSClosed) {
		t.Fatalf("close frame err = %v, want ErrWSClosed", err)
	}
}

func TestWSOversizeFrameRejectedBeforeAllocation(t *testing.T) {
	// Feed only a header declaring a 2 MiB payload (127-form length,
	// masked bit set): the server must reject from the declared length
	// alone, without waiting for (or allocating) the payload.
	a, b := net.Pipe()
	srv := &wsConn{nc: b, br: bufio.NewReader(b), isServer: true}
	errCh := make(chan error, 1)
	go func() {
		_, _, err := srv.ReadMessage()
		errCh <- err
	}()
	header := []byte{0x81, 0xff, 0, 0, 0, 0, 0, 0x20, 0, 0} // fin+text, masked, len=2MiB
	writeDone := make(chan struct{})
	go func() {
		_, _ = a.Write(header)
		close(writeDone)
	}()
	select {
	case err := <-errCh:
		if !errors.Is(err, ErrFrameTooLarge) {
			t.Fatalf("oversize frame err = %v, want ErrFrameTooLarge", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("oversize frame was not rejected promptly")
	}
	<-writeDone
}

func TestWSOversizeAssembledMessageRejected(t *testing.T) {
	client, server := pipePair()
	errCh := make(chan error, 1)
	go func() {
		_, _, err := server.ReadMessage()
		errCh <- err
	}()
	chunk := bytes.Repeat([]byte("x"), 600*1024)
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		_ = client.writeFrame(opText, chunk, false)
		_ = client.writeFrame(opContinuation, chunk, true)
	}()
	select {
	case err := <-errCh:
		if !errors.Is(err, ErrFrameTooLarge) {
			t.Fatalf("oversize assembled err = %v, want ErrFrameTooLarge", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("oversize assembled message was not rejected")
	}
	<-writeDone
}

func TestAcceptKeyKnownVector(t *testing.T) {
	// RFC 6455 section 1.3 example.
	got := acceptKey("dGhlIHNhbXBsZSBub25jZQ==")
	want := "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
	if got != want {
		t.Fatalf("acceptKey = %q, want %q", got, want)
	}
}
