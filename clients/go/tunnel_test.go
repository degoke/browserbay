package browserbay_test

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	browserbay "github.com/degoke/browserbay/clients/go"
)

// fakeRelay answers each CONNECT with answer(request). On 200 it then serves the connection with serve.
func fakeRelay(t *testing.T, answer func(*http.Request) (int, string), serve func(net.Conn, *bufio.Reader)) (string, chan *http.Request) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	seen := make(chan *http.Request, 10)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				reader := bufio.NewReader(conn)
				req, err := http.ReadRequest(reader)
				if err != nil {
					return
				}
				seen <- req
				status, body := answer(req)
				if status == 0 {
					return
				}
				fmt.Fprintf(conn, "HTTP/1.1 %d %s\r\nContent-Length: %d\r\n\r\n%s", status, http.StatusText(status), len(body), body)
				if status == http.StatusOK && serve != nil {
					serve(conn, reader)
				}
			}()
		}
	}()
	return "http://" + listener.Addr().String(), seen
}

func tunnelClient(t *testing.T, url string) *browserbay.Client {
	t.Helper()
	c, err := browserbay.New(browserbay.Options{URL: url, APIKey: apiKey})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestDialTunnelSendsCONNECTWithTheKeyAndLabelAndCarriesBytes(t *testing.T) {
	url, seen := fakeRelay(t, func(*http.Request) (int, string) { return 200, "" }, func(conn net.Conn, reader *bufio.Reader) {
		_, _ = io.Copy(conn, reader)
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := tunnelClient(t, url).DialTunnel(ctx, "site-org1", "ehr.local:443")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	req := <-seen
	if req.Method != http.MethodConnect || req.Host != "ehr.local:443" || req.Header.Get("Proxy-Authorization") != "Bearer "+apiKey ||
		req.Header.Get(browserbay.TunnelLabelHeader) != "site-org1" {
		t.Errorf("request: %s %s %v", req.Method, req.Host, req.Header)
	}
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, 4)
	if _, err := io.ReadFull(conn, got); err != nil || string(got) != "ping" {
		t.Errorf("echo: %q %v", got, err)
	}
}

func TestTunnelTransportReachesAHostThroughTheTunnel(t *testing.T) {
	url, seen := fakeRelay(t, func(*http.Request) (int, string) { return 200, "" }, func(conn net.Conn, reader *bufio.Reader) {
		req, err := http.ReadRequest(reader)
		if err != nil {
			return
		}
		body := "patient " + req.URL.Path
		fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
	})
	client := &http.Client{Transport: tunnelClient(t, url).TunnelTransport("site-org1"), Timeout: 5 * time.Second}
	resp, err := client.Get("http://ehr.local:8080/fhir/Patient/1")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if string(data) != "patient /fhir/Patient/1" {
		t.Errorf("body: %q", data)
	}
	if req := <-seen; req.Host != "ehr.local:8080" {
		t.Errorf("target: %s", req.Host)
	}
}

func TestDialTunnelErrorsSayWhatTheBoxSaidAndNeverTheKey(t *testing.T) {
	cases := []struct {
		status int
		body   string
		is     error
		says   string
	}{
		{403, `{"error":"forbidden","message":"This API key may not open tunnels through nodes with this label"}`, browserbay.ErrForbidden, "may not open tunnels"},
		{407, `{"error":"unauthorized"}`, nil, "did not accept the API key"},
		{503, `{"error":"node_unavailable","message":"No node with this label that opens tunnels is connected"}`, nil, "No node with this label"},
		{405, ``, browserbay.ErrUnsupported, "(405)"},
		{0, ``, browserbay.ErrUnsupported, "does not take CONNECT"},
	}
	for _, tc := range cases {
		url, _ := fakeRelay(t, func(*http.Request) (int, string) { return tc.status, tc.body }, nil)
		_, err := tunnelClient(t, url).DialTunnel(context.Background(), "site-org1", "ehr.local:443")
		if err == nil || !strings.Contains(err.Error(), tc.says) || strings.Contains(err.Error(), apiKey) {
			t.Errorf("%d: err = %v", tc.status, err)
		}
		if tc.is != nil && !errors.Is(err, tc.is) {
			t.Errorf("%d: not %v: %v", tc.status, tc.is, err)
		}
	}
}

func TestDialTunnelRefusesABadLabelOrTargetBeforeSendingAnything(t *testing.T) {
	c := tunnelClient(t, "http://127.0.0.1:1")
	for _, args := range [][2]string{{"bad label", "ehr.local:443"}, {"site", "ehr.local"}, {"site", "ehr.local:0"}, {"site", ":443"}} {
		if _, err := c.DialTunnel(context.Background(), args[0], args[1]); !errors.Is(err, browserbay.ErrInvalidArgument) {
			t.Errorf("%v: %v", args, err)
		}
	}
}
