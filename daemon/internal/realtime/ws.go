// Minimal RFC 6455 WebSocket framing on the Go standard library only.
//
// Scope: HTTP Upgrade handshake (client dial and server hijack), masked
// client text frames, unmasked server frames, fragmentation reassembly,
// ping -> pong, close. Binary frames are re-assembled and delivered but
// the Realtime client only sends and expects text frames (vsn 1.0.0 JSON).
package realtime

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	opContinuation = 0
	opText         = 1
	opBinary       = 2
	opClose        = 8
	opPing         = 9
	opPong         = 10
)

const websocketGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// ErrWSClosed reports a peer close frame or clean EOF.
var ErrWSClosed = errors.New("websocket closed")

// maxFrameSize bounds a single frame and one reassembled message. A
// Realtime change payload is one row of column metadata plus at most two
// row images as JSON — normally a few KiB. 1 MiB leaves orders of
// magnitude of headroom while bounding the allocation a peer-declared
// length can force. Oversize input is rejected with ErrFrameTooLarge
// before allocation, and the caller tears the connection down; it is
// never silently truncated.
const maxFrameSize = 1 << 20

// ErrFrameTooLarge reports a frame or reassembled message over maxFrameSize.
var ErrFrameTooLarge = errors.New("websocket frame too large")

type wsConn struct {
	nc       net.Conn
	br       *bufio.Reader
	isServer bool
	writeMu  sync.Mutex
}

func acceptKey(key string) string {
	h := sha1.New()
	_, _ = h.Write([]byte(key + websocketGUID))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

// dialWS performs the client handshake against rawURL (ws:// or wss://).
func dialWS(rawURL string) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("parse websocket url: %w", err)
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		if u.Scheme == "wss" {
			host += ":443"
		} else {
			host += ":80"
		}
	}
	d := net.Dialer{Timeout: 10 * time.Second}
	var nc net.Conn
	if u.Scheme == "wss" {
		nc, err = tls.DialWithDialer(&d, "tcp", host, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12})
	} else if u.Scheme == "ws" {
		nc, err = d.Dial("tcp", host)
	} else {
		return nil, fmt.Errorf("unsupported websocket scheme %q", u.Scheme)
	}
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", u.Host, err)
	}
	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("generate websocket key: %w", err)
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)
	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	var b strings.Builder
	fmt.Fprintf(&b, "GET %s HTTP/1.1\r\n", path)
	fmt.Fprintf(&b, "Host: %s\r\n", u.Host)
	b.WriteString("Upgrade: websocket\r\n")
	b.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&b, "Sec-WebSocket-Key: %s\r\n", key)
	b.WriteString("Sec-WebSocket-Version: 13\r\n")
	b.WriteString("\r\n")
	if _, err := io.WriteString(nc, b.String()); err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("write handshake: %w", err)
	}
	br := bufio.NewReader(nc)
	status, err := br.ReadString('\n')
	if err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("read handshake status: %w", err)
	}
	if !strings.Contains(status, "101") {
		_ = nc.Close()
		return nil, fmt.Errorf("handshake rejected: %s", strings.TrimSpace(status))
	}
	headers := map[string]string{}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			_ = nc.Close()
			return nil, fmt.Errorf("read handshake headers: %w", err)
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			break
		}
		k, v, ok := strings.Cut(line, ":")
		if ok {
			headers[strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
		}
	}
	if got, want := headers["sec-websocket-accept"], acceptKey(key); got != want {
		_ = nc.Close()
		return nil, errors.New("handshake: Sec-WebSocket-Accept mismatch")
	}
	return &wsConn{nc: nc, br: br, isServer: false}, nil
}

// upgradeServer hijacks an HTTP request into a server-side WebSocket.
func upgradeServer(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return nil, errors.New("missing Upgrade: websocket header")
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		return nil, errors.New("missing Sec-WebSocket-Key header")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		return nil, errors.New("response writer cannot hijack")
	}
	nc, brw, err := hj.Hijack()
	if err != nil {
		return nil, fmt.Errorf("hijack: %w", err)
	}
	var b strings.Builder
	b.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	b.WriteString("Upgrade: websocket\r\n")
	b.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&b, "Sec-WebSocket-Accept: %s\r\n", acceptKey(key))
	b.WriteString("\r\n")
	if _, err := io.WriteString(nc, b.String()); err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("write upgrade response: %w", err)
	}
	return &wsConn{nc: nc, br: brw.Reader, isServer: true}, nil
}

func (c *wsConn) writeFrame(opcode int, payload []byte, fin bool) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	var hdr [14]byte
	hdr[0] = byte(opcode)
	if fin {
		hdr[0] |= 0x80
	}
	maskBit := byte(0)
	if !c.isServer {
		maskBit = 0x80
	}
	n := 0
	switch l := len(payload); {
	case l < 126:
		hdr[1] = maskBit | byte(l)
		n = 2
	case l <= 0xffff:
		hdr[1] = maskBit | 126
		binary.BigEndian.PutUint16(hdr[2:], uint16(l))
		n = 4
	default:
		hdr[1] = maskBit | 127
		binary.BigEndian.PutUint64(hdr[2:], uint64(l))
		n = 10
	}
	body := payload
	if !c.isServer {
		var maskKey [4]byte
		if _, err := rand.Read(maskKey[:]); err != nil {
			return fmt.Errorf("frame mask key: %w", err)
		}
		copy(hdr[n:], maskKey[:])
		n += 4
		body = make([]byte, len(payload))
		for i, v := range payload {
			body[i] = v ^ maskKey[i%4]
		}
	}
	frame := append(hdr[:n], body...)
	_, err := c.nc.Write(frame)
	if err != nil {
		return fmt.Errorf("write frame: %w", err)
	}
	return nil
}

func (c *wsConn) SendText(text string) error {
	return c.writeFrame(opText, []byte(text), true)
}

func (c *wsConn) writePong(payload []byte) error {
	return c.writeFrame(opPong, payload, true)
}

// SendCloseFrame sends a normal-closure frame without closing the socket.
func (c *wsConn) SendCloseFrame() error {
	var code [2]byte
	binary.BigEndian.PutUint16(code[:], 1000)
	return c.writeFrame(opClose, code[:], true)
}

// Abort closes the underlying TCP connection with SO_LINGER off so the peer
// observes an abrupt drop (used by the mock server's forced disconnect).
func (c *wsConn) Abort() {
	if tc, ok := c.nc.(*net.TCPConn); ok {
		_ = tc.SetLinger(0)
	}
	_ = c.nc.Close()
}

func (c *wsConn) Close() error {
	_ = c.SendCloseFrame()
	return c.nc.Close()
}

func (c *wsConn) readFrame() (fin bool, opcode int, payload []byte, err error) {
	var head [2]byte
	if _, err := io.ReadFull(c.br, head[:]); err != nil {
		return false, 0, nil, err
	}
	fin = head[0]&0x80 != 0
	opcode = int(head[0] & 0x0f)
	masked := head[1]&0x80 != 0
	length := uint64(head[1] & 0x7f)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if length > maxFrameSize {
		return false, 0, nil, fmt.Errorf("websocket frame length %d exceeds maximum %d: %w", length, maxFrameSize, ErrFrameTooLarge)
	}
	if c.isServer && !masked {
		return false, 0, nil, errors.New("client frame not masked")
	}
	if !c.isServer && masked {
		return false, 0, nil, errors.New("server frame masked")
	}
	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
			return false, 0, nil, err
		}
	}
	payload = make([]byte, length)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return false, 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}
	return fin, opcode, payload, nil
}

// ReadMessage returns one complete data message, answering pings with pongs
// and re-assembling fragmented frames. Close frames surface as ErrWSClosed.
func (c *wsConn) ReadMessage() (opcode int, payload []byte, err error) {
	var assembled []byte
	dataOpcode := opText
	fragmented := false
	for {
		fin, op, pay, err := c.readFrame()
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return 0, nil, ErrWSClosed
			}
			return 0, nil, err
		}
		switch op {
		case opPing:
			if err := c.writePong(pay); err != nil {
				return 0, nil, err
			}
			continue
		case opPong:
			continue
		case opClose:
			return 0, nil, ErrWSClosed
		case opText, opBinary:
			if fragmented {
				return 0, nil, errors.New("new data frame during fragmented message")
			}
			dataOpcode = op
			if fin {
				return op, pay, nil
			}
			fragmented = true
			assembled = append(assembled, pay...)
		case opContinuation:
			if !fragmented {
				return 0, nil, errors.New("continuation frame without preceding data frame")
			}
			if len(assembled)+len(pay) > maxFrameSize {
				return 0, nil, fmt.Errorf("websocket message exceeds maximum %d in fragmented frames: %w", maxFrameSize, ErrFrameTooLarge)
			}
			assembled = append(assembled, pay...)
			if fin {
				return dataOpcode, assembled, nil
			}
		default:
			return 0, nil, fmt.Errorf("unknown opcode %d", op)
		}
	}
}
