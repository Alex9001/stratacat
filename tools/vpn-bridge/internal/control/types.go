package control

import "time"

type Tunnel struct {
	ReasonCode string    `json:"reason_code,omitempty"`
	Permanent  bool      `json:"permanent,omitempty"`
	ID         string    `json:"id"`
	Type       string    `json:"type"`
	State      string    `json:"state"`
	Error      string    `json:"error,omitempty"`
	Endpoint   string    `json:"endpoint,omitempty"`
	Username   string    `json:"username,omitempty"`
	Password   string    `json:"password,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
	StartedAt  time.Time `json:"started_at,omitempty"`
	UpdatedAt  time.Time `json:"updated_at"`
}

type StartTunnelRequest struct {
	ID             string   `json:"id"`
	Type           string   `json:"type"`
	Config         string   `json:"config"`
	Namespace      string   `json:"namespace,omitempty"`
	HostInterface  string   `json:"host_interface,omitempty"`
	AllowDangerous []string `json:"allow_dangerous,omitempty"`
}

type TunnelActionRequest struct {
	ID string `json:"id"`
}

type ValidateRequest struct {
	Type           string   `json:"type"`
	Config         string   `json:"config"`
	AllowDangerous []string `json:"allow_dangerous,omitempty"`
}

type ValidateResponse struct {
	ReasonCode string `json:"reason_code,omitempty"`
	Valid      bool   `json:"valid"`
	Error      string `json:"error,omitempty"`
}

type HealthResponse struct {
	OK      bool   `json:"ok"`
	Service string `json:"service"`
	Version string `json:"version"`
}

type errorResponse struct {
	ReasonCode string `json:"reason_code,omitempty"`
	Error      string `json:"error"`
}
