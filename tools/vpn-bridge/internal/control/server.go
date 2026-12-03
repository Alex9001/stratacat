package control

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const maxRequestBody = 1024 * 1024

type Controller interface {
	ListTunnels(ctx context.Context) []Tunnel
	StartTunnel(ctx context.Context, req StartTunnelRequest) (Tunnel, error)
	RestartTunnel(ctx context.Context, id string) (Tunnel, error)
	StopTunnel(ctx context.Context, id string) (Tunnel, error)
	TunnelStatus(ctx context.Context, id string) (Tunnel, error)
	ValidateTunnel(ctx context.Context, req ValidateRequest) error
}

type ServerConfig struct {
	Token      string
	Address    string
	UnixSocket string
	Version    string
}

type Server struct {
	cfg        ServerConfig
	controller Controller

	mu       sync.Mutex
	listener net.Listener
	http     *http.Server
	unixPath string
	unixFile os.FileInfo
	closed   bool
}

func NewServer(cfg ServerConfig, controller Controller) (*Server, error) {
	if controller == nil {
		return nil, errors.New("control controller is nil")
	}
	if len(cfg.Token) < 16 {
		return nil, errors.New("control bearer token must contain at least 16 characters")
	}
	if cfg.Address == "" && cfg.UnixSocket == "" {
		cfg.Address = "127.0.0.1:0"
	}
	if cfg.Address != "" && cfg.UnixSocket != "" {
		return nil, errors.New("configure either TCP address or UNIX socket, not both")
	}
	if cfg.Version == "" {
		cfg.Version = "dev"
	}
	s := &Server{cfg: cfg, controller: controller}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/tunnels", s.handleTunnels)
	mux.HandleFunc("/tunnels/", s.handleTunnelByID)
	mux.HandleFunc("/validate", s.handleValidate)
	s.http = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    32 * 1024,
	}
	return s, nil
}

func (s *Server) Start() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("control server is closed")
	}
	if s.listener != nil {
		return errors.New("control server is already running")
	}
	var listener net.Listener
	var unixPath string
	var err error
	if s.cfg.UnixSocket != "" {
		listener, unixPath, s.unixFile, err = listenUnix0600(s.cfg.UnixSocket)
	} else {
		address := s.cfg.Address
		if host, port, _ := net.SplitHostPort(address); host == "localhost" {
			address = net.JoinHostPort("127.0.0.1", port)
		}
		if err = validateLoopbackAddress(address); err == nil {
			listener, err = net.Listen("tcp", address)
		}
	}
	if err != nil {
		return err
	}

	s.listener = listener
	s.unixPath = unixPath
	go func() {
		_ = s.http.Serve(listener)
	}()
	return nil
}

func (s *Server) Close(ctx context.Context) error {
	s.mu.Lock()
	listener := s.listener
	unixPath := s.unixPath
	unixFile := s.unixFile
	s.listener = nil
	s.unixPath = ""
	s.closed = true
	s.mu.Unlock()
	// Shutdown does not own a listener until Serve registers it.
	if listener != nil {
		_ = listener.Close()
	}
	err := s.http.Shutdown(ctx)
	if err != nil {
		_ = s.http.Close()
	}
	if unixPath != "" {
		if current, statErr := os.Lstat(unixPath); statErr == nil && os.SameFile(current, unixFile) {
			_ = os.Remove(unixPath)
		}
	}
	return err
}

func (s *Server) Addr() net.Addr {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listener == nil {
		return nil
	}
	return s.listener.Addr()
}

func validateLoopbackAddress(address string) error {
	host, port, err := net.SplitHostPort(address)
	if err != nil || port == "" {
		return errors.New("control address must be host:port")
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return errors.New("control server may only bind to loopback")
	}
	return nil
}

func listenUnix0600(finalPath string) (net.Listener, string, os.FileInfo, error) {
	if finalPath == "" || strings.ContainsRune(finalPath, 0) {
		return nil, "", nil, errors.New("UNIX socket path is invalid")
	}
	finalPath, err := filepath.Abs(finalPath)
	if err != nil {
		return nil, "", nil, errors.New("failed resolving UNIX socket path")
	}
	dir := filepath.Dir(finalPath)
	tmpDir, err := os.MkdirTemp(dir, ".s-")
	if err != nil {
		return nil, "", nil, err
	}
	defer os.RemoveAll(tmpDir)
	tmpPath := filepath.Join(tmpDir, "s")
	listener, err := net.Listen("unix", tmpPath)
	if err != nil {
		return nil, "", nil, err
	}
	listener.(*net.UnixListener).SetUnlinkOnClose(false)
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		listener.Close()
		return nil, "", nil, errors.New("failed securing UNIX socket permissions")
	}
	socket, err := os.Lstat(tmpPath)
	if err != nil {
		listener.Close()
		return nil, "", nil, errors.New("failed reading UNIX socket metadata")
	}
	if err := os.Link(tmpPath, finalPath); err != nil {
		listener.Close()
		return nil, "", nil, fmt.Errorf("failed installing UNIX socket: %w", err)
	}
	return listener, finalPath, socket, nil
}

func (s *Server) authorized(w http.ResponseWriter, r *http.Request) bool {
	header := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if !strings.HasPrefix(header, prefix) {
		writeError(w, http.StatusUnauthorized, "missing bearer token")
		return false
	}
	got := strings.TrimPrefix(header, prefix)
	if subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) != 1 {
		writeError(w, http.StatusUnauthorized, "invalid bearer token")
		return false
	}
	return true
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(w, r) {
		return
	}
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeJSON(w, http.StatusOK, HealthResponse{OK: true, Service: "brandbrowser-vpn-bridge", Version: s.cfg.Version})
}

func (s *Server) handleTunnels(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(w, r) {
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"tunnels": s.controller.ListTunnels(r.Context())})
	case http.MethodPost:
		var req StartTunnelRequest
		if err := decodeJSON(w, r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON request")
			return
		}
		tunnel, err := s.controller.StartTunnel(r.Context(), req)
		if err != nil {
			writeError(w, statusForControllerError(err), safeError(err))
			return
		}
		writeJSON(w, http.StatusOK, tunnel)
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleTunnelByID(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(w, r) {
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/tunnels/")
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeError(w, http.StatusNotFound, "tunnel not found")
		return
	}
	id := parts[0]
	// Action-shaped aliases are kept alongside the resource-shaped routes so
	// callers can use /tunnels/start, /tunnels/stop, and /tunnels/status.
	if len(parts) == 1 && (r.Method == http.MethodPost || (id == "status" && r.Method == http.MethodGet && r.URL.Query().Has("id"))) {
		switch id {
		case "start":
			if r.Method != http.MethodPost {
				writeError(w, http.StatusMethodNotAllowed, "method not allowed")
				return
			}
			var req StartTunnelRequest
			if err := decodeJSON(w, r, &req); err != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON request")
				return
			}
			tunnel, err := s.controller.StartTunnel(r.Context(), req)
			if err != nil {
				writeError(w, statusForControllerError(err), safeError(err))
				return
			}
			writeJSON(w, http.StatusOK, tunnel)
			return
		case "stop", "status":
			var action TunnelActionRequest
			if r.Method == http.MethodGet && id == "status" {
				action.ID = r.URL.Query().Get("id")
			} else {
				if r.Method != http.MethodPost {
					writeError(w, http.StatusMethodNotAllowed, "method not allowed")
					return
				}
				if err := decodeJSON(w, r, &action); err != nil {
					writeError(w, http.StatusBadRequest, "invalid JSON request")
					return
				}
			}
			var tunnel Tunnel
			var err error
			if id == "stop" {
				tunnel, err = s.controller.StopTunnel(r.Context(), action.ID)
			} else {
				tunnel, err = s.controller.TunnelStatus(r.Context(), action.ID)
			}
			if err != nil {
				writeError(w, statusForControllerError(err), safeError(err))
				return
			}
			writeJSON(w, http.StatusOK, tunnel)
			return
		}
	}
	if r.Method == http.MethodGet && (len(parts) == 1 || (len(parts) == 2 && parts[1] == "status")) {
		tunnel, err := s.controller.TunnelStatus(r.Context(), id)
		if err != nil {
			writeError(w, statusForControllerError(err), safeError(err))
			return
		}
		writeJSON(w, http.StatusOK, tunnel)
		return
	}
	if len(parts) == 2 && parts[1] == "stop" && r.Method == http.MethodPost {
		tunnel, err := s.controller.StopTunnel(r.Context(), id)
		if err != nil {
			writeError(w, statusForControllerError(err), safeError(err))
			return
		}
		writeJSON(w, http.StatusOK, tunnel)
		return
	}
	if len(parts) == 2 && parts[1] == "start" && r.Method == http.MethodPost {
		tunnel, err := s.controller.RestartTunnel(r.Context(), id)
		if err != nil {
			writeError(w, statusForControllerError(err), safeError(err))
			return
		}
		writeJSON(w, http.StatusOK, tunnel)
		return
	}
	writeError(w, http.StatusMethodNotAllowed, "method not allowed")
}

func (s *Server) handleValidate(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req ValidateRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON request")
		return
	}
	if err := s.controller.ValidateTunnel(r.Context(), req); err != nil {
		writeJSON(w, http.StatusOK, ValidateResponse{Valid: false, Error: safeError(err)})
		return
	}
	writeJSON(w, http.StatusOK, ValidateResponse{Valid: true})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, out any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBody)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(out); err != nil {
		return err
	}
	var extra struct{}
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("multiple JSON values")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, errorResponse{Error: message})
}

func statusForControllerError(err error) int {
	if errors.Is(err, ErrNotFound) {
		return http.StatusNotFound
	}
	if errors.Is(err, ErrInvalidRequest) {
		return http.StatusBadRequest
	}
	return http.StatusBadGateway
}

func safeError(err error) string {
	if err == nil {
		return ""
	}
	message := err.Error()
	if len(message) > 240 {
		message = message[:240]
	}
	return message
}

func (s *Server) String() string {
	return fmt.Sprintf("control server bound to %s", s.Addr())
}
