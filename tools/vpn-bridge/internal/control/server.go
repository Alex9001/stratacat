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
	"syscall"
	"time"
)

const maxRequestBody = 2 << 20

type Controller interface {
	ListTunnels(ctx context.Context) []Tunnel
	StartTunnel(ctx context.Context, req StartTunnelRequest) (Tunnel, error)
	ReverifyTunnel(ctx context.Context, id string) (Tunnel, error)
	RestartTunnel(ctx context.Context, id string) (Tunnel, error)
	StopTunnel(ctx context.Context, id string) (Tunnel, error)
	TunnelStatus(ctx context.Context, id string) (Tunnel, error)
	DeleteTunnel(ctx context.Context, id string) error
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
		WriteTimeout:      20 * time.Second,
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
	var err error
	if s.cfg.UnixSocket != "" {
		listener, err = listenUnix0600(s.cfg.UnixSocket)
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
	go func() {
		_ = s.http.Serve(listener)
	}()
	return nil
}

func (s *Server) Close(ctx context.Context) error {
	s.mu.Lock()
	listener := s.listener
	s.listener = nil
	s.closed = true
	s.mu.Unlock()
	err := s.http.Shutdown(ctx)
	if err != nil {
		_ = s.http.Close()
	}
	// Shutdown closes registered listeners. Close it directly in case Serve
	// was still starting when Shutdown ran.
	if listener != nil {
		closeErr := listener.Close()
		if !errors.Is(closeErr, net.ErrClosed) {
			err = errors.Join(err, closeErr)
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

func listenUnix0600(finalPath string) (net.Listener, error) {
	if finalPath == "" || strings.ContainsRune(finalPath, 0) {
		return nil, errors.New("UNIX socket path is invalid")
	}
	finalPath, err := filepath.Abs(finalPath)
	if err != nil {
		return nil, errors.New("failed resolving UNIX socket path")
	}
	parent, err := openDirectory(filepath.Dir(finalPath), false)
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			parent.file.Close()
		}
	}()
	dir := parent.path
	finalPath = filepath.Join(dir, filepath.Base(finalPath))
	if err := removeStaleUnixSocketWithDial(parent, finalPath, net.DialTimeout); err != nil {
		return nil, err
	}
	tmpDir, err := os.MkdirTemp(dir, ".s-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)
	tmpPath := filepath.Join(tmpDir, "s")
	listener, err := net.Listen("unix", tmpPath)
	if err != nil {
		return nil, err
	}
	listener.(*net.UnixListener).SetUnlinkOnClose(false)
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		listener.Close()
		return nil, errors.New("failed securing UNIX socket permissions")
	}
	socket, err := os.Lstat(tmpPath)
	if err != nil {
		listener.Close()
		return nil, errors.New("failed reading UNIX socket metadata")
	}
	if err := os.Link(tmpPath, finalPath); err != nil {
		listener.Close()
		return nil, fmt.Errorf("failed installing UNIX socket: %w", err)
	}
	keep = true
	return &controlSocket{Listener: listener, parent: parent, path: finalPath, socket: socket}, nil
}

type controlSocket struct {
	net.Listener
	parent *controlDir
	path   string
	socket os.FileInfo
	once   sync.Once
	err    error
}

func (s *controlSocket) Close() error {
	s.once.Do(func() {
		defer s.parent.file.Close()
		s.err = s.Listener.Close()
		if _, err := s.parent.check(); err != nil {
			s.err = errors.Join(s.err, err)
			return
		}
		current, err := os.Lstat(s.path)
		if err == nil && os.SameFile(current, s.socket) {
			err = os.Remove(s.path)
		}
		if !errors.Is(err, os.ErrNotExist) {
			s.err = errors.Join(s.err, err)
		}
	})
	return s.err
}

func removeStaleUnixSocketWithDial(parent *controlDir, path string, dial func(network, address string, timeout time.Duration) (net.Conn, error)) error {
	socket, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if socket.Mode()&os.ModeSocket == 0 {
		return errors.New("UNIX socket path is occupied by a non-socket")
	}

	conn, err := dial("unix", path, 200*time.Millisecond)
	if err == nil {
		conn.Close()
		return errors.New("UNIX socket already has an active listener")
	}
	if errors.Is(err, syscall.ENOENT) {
		return nil
	}
	if !errors.Is(err, syscall.ECONNREFUSED) {
		return fmt.Errorf("failed probing existing UNIX socket: %w", err)
	}

	// The path may have changed while the dial was in progress.
	if _, err := parent.check(); err != nil {
		return err
	}
	current, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if current.Mode()&os.ModeSocket == 0 || !os.SameFile(current, socket) {
		return errors.New("UNIX socket path changed during startup")
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return &os.PathError{Op: "unlink", Path: path, Err: err}
	}
	return nil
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
	writeJSON(w, http.StatusOK, HealthResponse{OK: true, Service: "stratacat-vpn-bridge", Version: s.cfg.Version})
}

func (s *Server) handleTunnels(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(w, r) {
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"tunnels": s.controller.ListTunnels(r.Context())})
	case http.MethodPost:
		s.handleStartTunnel(w, r)
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleStartTunnel(w http.ResponseWriter, r *http.Request) {
	var req StartTunnelRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeError(w, err)
		return
	}
	if reservedTunnelID(req.ID) {
		writeError(w, http.StatusBadRequest, "tunnel ID is reserved")
		return
	}
	tunnel, err := s.controller.StartTunnel(r.Context(), req)
	if err != nil {
		writeJSON(w, statusForControllerError(err), errorResponse{Error: safeError(err), ReasonCode: reasonCode(err)})
		return
	}
	writeJSON(w, http.StatusOK, tunnel)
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
			s.handleStartTunnel(w, r)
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
					writeDecodeError(w, err)
					return
				}
			}
			if reservedTunnelID(action.ID) {
				writeError(w, http.StatusBadRequest, "tunnel ID is reserved")
				return
			}
			var tunnel Tunnel
			var err error
			if id == "stop" {
				tunnel, err = s.controller.StopTunnel(r.Context(), action.ID)
			} else {
				tunnel, err = s.controller.TunnelStatus(r.Context(), action.ID)
			}
			if err != nil {
				writeJSON(w, statusForControllerError(err), errorResponse{Error: safeError(err), ReasonCode: reasonCode(err)})
				return
			}
			writeJSON(w, http.StatusOK, tunnel)
			return
		}
	}
	if reservedTunnelID(id) {
		writeError(w, http.StatusBadRequest, "tunnel ID is reserved")
		return
	}
	if r.Method == http.MethodDelete && len(parts) == 1 {
		if err := s.controller.DeleteTunnel(r.Context(), id); err != nil {
			writeJSON(w, statusForControllerError(err), errorResponse{Error: safeError(err), ReasonCode: reasonCode(err)})
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method == http.MethodGet && (len(parts) == 1 || (len(parts) == 2 && parts[1] == "status")) {
		tunnel, err := s.controller.TunnelStatus(r.Context(), id)
		if err != nil {
			writeJSON(w, statusForControllerError(err), errorResponse{Error: safeError(err), ReasonCode: reasonCode(err)})
			return
		}
		writeJSON(w, http.StatusOK, tunnel)
		return
	}
	if len(parts) == 2 && parts[1] == "stop" && r.Method == http.MethodPost {
		tunnel, err := s.controller.StopTunnel(r.Context(), id)
		if err != nil {
			writeJSON(w, statusForControllerError(err), errorResponse{Error: safeError(err), ReasonCode: reasonCode(err)})
			return
		}
		writeJSON(w, http.StatusOK, tunnel)
		return
	}
	if len(parts) == 2 && (parts[1] == "start" || parts[1] == "reverify") && r.Method == http.MethodPost {
		action := s.controller.RestartTunnel
		if parts[1] == "reverify" {
			action = s.controller.ReverifyTunnel
		}
		tunnel, err := action(r.Context(), id)
		if err != nil {
			writeJSON(w, statusForControllerError(err), errorResponse{Error: safeError(err), ReasonCode: reasonCode(err)})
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
		writeDecodeError(w, err)
		return
	}
	if err := s.controller.ValidateTunnel(r.Context(), req); err != nil {
		writeJSON(w, http.StatusOK, ValidateResponse{Valid: false, Error: safeError(err), ReasonCode: reasonCode(err)})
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
		if err != nil {
			return err
		}
		return errors.New("multiple JSON values")
	}
	return nil
}

func writeDecodeError(w http.ResponseWriter, err error) {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge, "request body exceeds size limit")
		return
	}
	writeError(w, http.StatusBadRequest, "invalid JSON request")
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
