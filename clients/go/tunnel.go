package browserbay

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// TunnelLabelHeader names the node label of a tunnel in the CONNECT request.
const TunnelLabelHeader = "X-Browserbay-Node-Label"

// DialTunnel opens a TCP connection to addr ("host:port") through a node of the box that carries label. The node's
// operator lists the targets it opens tunnels to (BROWSERBAY_TUNNEL_ALLOW), and the box must let this client's API key
// use the label (BROWSERBAY_TUNNEL_KEYS). The box sees only the bytes: run TLS to the target over the connection, as
// [Client.TunnelTransport] does.
//
// It fails with [ErrForbidden] when the key may not use the label or the node will not open a tunnel to addr, with
// [ErrUnsupported] when the box (or a proxy in front of it) does not take CONNECT, and with an *[Error] for any other
// answer, such as 503 when no node with the label is connected.
func (c *Client) DialTunnel(ctx context.Context, label, addr string) (net.Conn, error) {
	if !namePattern.MatchString(label) || len(label) > 63 {
		return nil, invalid("a tunnel's label is letters, digits, \"_\", \".\" and \"-\", up to 63 characters")
	}
	host, portText, err := net.SplitHostPort(addr)
	if port, perr := strconv.Atoi(portText); err != nil || host == "" || perr != nil || port < 1 || port > 65535 {
		return nil, invalid("a tunnel's target is host:port, such as ehr.local:443")
	}
	box, err := url.Parse(c.boxURL)
	if err != nil {
		return nil, invalid("the browserbay URL is not a URL")
	}
	secure := box.Scheme == "https"
	boxAddr := box.Host
	if box.Port() == "" {
		boxAddr = net.JoinHostPort(box.Hostname(), map[bool]string{true: "443", false: "80"}[secure])
	}
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", boxAddr)
	if err != nil {
		return nil, fmt.Errorf("browserbay: could not reach the box for a tunnel: %w", err)
	}
	// The CONNECT exchange is bounded by the context, or by the client's usual request timeout.
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(requestTimeout)
	}
	_ = conn.SetDeadline(deadline)
	if secure {
		tlsConn := tls.Client(conn, &tls.Config{ServerName: box.Hostname(), MinVersion: tls.VersionTLS12})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			conn.Close()
			return nil, fmt.Errorf("browserbay: could not reach the box for a tunnel: %w", err)
		}
		conn = tlsConn
	}
	req := &http.Request{
		Method: http.MethodConnect,
		URL:    &url.URL{Opaque: addr},
		Host:   addr,
		Header: http.Header{
			"Proxy-Authorization": {"Bearer " + c.apiKey},
			TunnelLabelHeader:     {label},
		},
	}
	if err := req.Write(conn); err != nil {
		conn.Close()
		return nil, fmt.Errorf("browserbay: could not ask the box for a tunnel: %w", err)
	}
	reader := bufio.NewReader(conn)
	resp, err := http.ReadResponse(reader, req)
	if err != nil {
		conn.Close()
		// A relay that does not know CONNECT closes the connection without an answer.
		return nil, unsupported(0, "the box did not answer the tunnel request: it, or a proxy in front of it, does not take CONNECT")
	}
	if resp.StatusCode != http.StatusOK {
		data, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		conn.Close()
		return nil, tunnelError(resp.StatusCode, data)
	}
	_ = conn.SetDeadline(time.Time{})
	if reader.Buffered() > 0 {
		return &bufferedConn{Conn: conn, reader: reader}, nil
	}
	return conn, nil
}

// TunnelTransport returns an *http.Transport whose connections go through tunnels to nodes that carry label, so an
// *http.Client made with it reaches the hosts those nodes allow. TLS runs end to end to the target.
func (c *Client) TunnelTransport(label string) *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, _, addr string) (net.Conn, error) {
		return c.DialTunnel(ctx, label, addr)
	}
	return transport
}

func tunnelError(status int, data []byte) error {
	e := errorFrom(status, data, "the box did not open the tunnel (%d)", status)
	var body struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(data, &body) == nil && body.Message != "" {
		e.Message += ": " + body.Message
	}
	switch status {
	case http.StatusProxyAuthRequired:
		e.Code = "unauthorized"
		e.Message = "the box did not accept the API key for a tunnel"
	case http.StatusForbidden:
		e.cause = ErrForbidden
	case http.StatusMethodNotAllowed, http.StatusNotImplemented:
		e.cause = ErrUnsupported
	}
	return e
}

// bufferedConn is a connection whose first bytes were already read with the CONNECT answer.
type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (b *bufferedConn) Read(p []byte) (int, error) { return b.reader.Read(p) }
