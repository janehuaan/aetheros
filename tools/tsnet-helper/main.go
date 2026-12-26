// tsnet-helper exposes the AetherOS LAN server over a Tailscale tailnet.
//
// It runs as a long-lived background service and serves a small JSON control API on
// 127.0.0.1:8767 so the AetherOS daemon (which may restart at any time) can drive it:
//   GET /status -> {hostname,ip,url,running,authUrl,error}
//   POST /start {"hostname":"aetheros","port":8765,"dataDir":"..."}
//   POST /stop
// The helper survives daemon restarts and only exits on explicit /stop or process kill.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

type startRequest struct {
	Hostname string `json:"hostname"`
	Port     int    `json:"port"`
	DataDir  string `json:"dataDir"`
}

type status struct {
	Running  bool   `json:"running"`
	Hostname string `json:"hostname,omitempty"`
	IP       string `json:"ip,omitempty"`
	URL      string `json:"url,omitempty"`
	AuthURL  string `json:"authUrl,omitempty"`
	Error    string `json:"error,omitempty"`
}

var (
	mu         sync.Mutex
	server     *tsnet.Server
	lastErr    string
	hostname   string
	listenPort int
	authURL    string
	cancelRun  context.CancelFunc
)

func currentStatus() status {
	mu.Lock()
	s, host, port, err, auth := server, hostname, listenPort, lastErr, authURL
	mu.Unlock()
	st := status{Running: s != nil, Hostname: host, Error: err, AuthURL: auth}
	if s == nil {
		return st
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	lc, lerr := s.LocalClient()
	if lerr != nil {
		st.Error = lerr.Error()
		return st
	}
	stt, serr := lc.Status(ctx)
	if serr != nil {
		st.Error = serr.Error()
		return st
	}
	if stt.Self != nil {
		for _, addr := range stt.Self.TailscaleIPs {
			st.IP = addr.String()
			break
		}
		if stt.Self.DNSName != "" {
			st.URL = fmt.Sprintf("https://%s:%d", strings.TrimSuffix(stt.Self.DNSName, "."), port)
		}
	}
	if stt.AuthURL != "" {
		st.AuthURL = stt.AuthURL
	}
	return st
}

func startNode(req startRequest) {
	if req.Port <= 0 {
		req.Port = 8765
	}
	dir := req.DataDir
	if dir == "" {
		dir = os.Getenv("AETHER_TSNET_DIR")
	}
	s := &tsnet.Server{
		Hostname:  req.Hostname,
		Dir:       dir,
		Ephemeral: false,
		Logf: func(format string, args ...any) {
			line := fmt.Sprintf(format, args...)
			if i := strings.Index(line, "https://login.tailscale.com/"); i >= 0 {
				end := strings.IndexAny(line[i:], " \t\r\n")
				if end < 0 {
					end = len(line) - i
				}
				mu.Lock()
				authURL = strings.TrimSpace(line[i : i+end])
				mu.Unlock()
			}
			if os.Getenv("AETHER_TSNET_DEBUG") != "" {
				fmt.Fprintf(os.Stderr, "[tsnet] %s\n", line)
			}
		},
	}
	mu.Lock()
	server = s
	hostname = req.Hostname
	listenPort = req.Port
	lastErr = ""
	authURL = ""
	mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	mu.Lock(); cancelRun = cancel; mu.Unlock()
	go func() {
		if err := s.Start(); err != nil {
			mu.Lock(); lastErr = err.Error(); server = nil; mu.Unlock()
			return
		}
		// Prefer HTTPS (auto certs). If the tailnet has not enabled HTTPS certificates
		// yet, fall back to plain HTTP on the tailnet — WireGuard already encrypts it.
		ln, err := s.ListenTLS("tcp", fmt.Sprintf(":%d", req.Port))
		if err != nil {
			if strings.Contains(err.Error(), "enable HTTPS") {
				if ln2, err2 := s.Listen("tcp", fmt.Sprintf(":%d", req.Port)); err2 == nil {
					ln = ln2
				} else {
					mu.Lock(); lastErr = err2.Error(); mu.Unlock()
					return
				}
			} else {
				mu.Lock(); lastErr = err.Error(); mu.Unlock()
				return
			}
		}
		target, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", req.Port))
		proxy := httputil.NewSingleHostReverseProxy(target)
		httpServer := &http.Server{Handler: proxy}
		go func() { _ = httpServer.Serve(ln) }()
		<-ctx.Done()
		_ = httpServer.Close()
		_ = s.Close()
	}()
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(currentStatus())
	})
	mux.HandleFunc("/start", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var req startRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		mu.Lock(); already := server != nil; mu.Unlock()
		if already {
			w.Header().Set("content-type", "application/json")
			_ = json.NewEncoder(w).Encode(currentStatus())
			return
		}
		startNode(req)
		// Wait up to 30s for the login URL or a ready node so callers see progress.
		deadline := time.Now().Add(30 * time.Second)
		for {
			st := currentStatus()
			if st.URL != "" || st.AuthURL != "" || st.Error != "" || time.Now().After(deadline) {
				w.Header().Set("content-type", "application/json")
				_ = json.NewEncoder(w).Encode(st)
				return
			}
			time.Sleep(500 * time.Millisecond)
		}
	})
	mux.HandleFunc("/stop", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		cancel := cancelRun
		s := server
		server = nil
		mu.Unlock()
		if cancel != nil { cancel() }
		if s != nil { _ = s.Close() }
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"stopped": true})
	})

	addr := "127.0.0.1:8767"
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		// Another helper is already running; this process has nothing to do.
		fmt.Println("control api busy:", err)
		os.Exit(0)
	}
	fmt.Println("tsnet-helper control api on", addr)
	_ = http.Serve(ln, mux)
}
