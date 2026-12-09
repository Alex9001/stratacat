// Package browser defines the tool and parameter names shared by MCP and the CLI.
package browser

import (
	"context"
	"encoding/json"
	"time"
)

type Property struct {
	Type       string              `json:"type"`
	Enum       []string            `json:"enum,omitempty"`
	Items      *Property           `json:"items,omitempty"`
	Properties map[string]Property `json:"properties,omitempty"`
	Required   []string            `json:"required,omitempty"`
}

type Schema struct {
	Type                 string              `json:"type"`
	Properties           map[string]Property `json:"properties"`
	Required             []string            `json:"required,omitempty"`
	AdditionalProperties bool                `json:"additionalProperties"`
}

type Tool struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	InputSchema Schema `json:"inputSchema"`
	Method      string `json:"-"`
	Session     bool   `json:"-"`
}

func tool(name, method, description string, session bool, required []string, fields map[string]Property) Tool {
	if fields == nil {
		fields = make(map[string]Property)
	}
	if session {
		fields["session_id"] = str
	}
	return Tool{
		Name: name, Method: method, Description: description, Session: session,
		InputSchema: Schema{Type: "object", Properties: fields, Required: required},
	}
}

var (
	str     = Property{Type: "string"}
	integer = Property{Type: "integer"}
	number  = Property{Type: "number"}
	boolean = Property{Type: "boolean"}
	object  = Property{Type: "object"}
	strings = Property{Type: "array", Items: &str}

	batchStep = Property{Type: "object", Required: []string{"action"}, Properties: map[string]Property{
		"action":      {Type: "string", Enum: []string{"click", "hover", "drag", "scroll", "fill", "insert_text", "press_key", "select_option", "wait_for"}},
		"ref":         str,
		"x":           number,
		"y":           number,
		"from_ref":    str,
		"from_x":      number,
		"from_y":      number,
		"to_ref":      str,
		"to_x":        number,
		"to_y":        number,
		"delta_x":     number,
		"delta_y":     number,
		"button":      {Type: "string", Enum: []string{"left", "middle", "right", "back", "forward"}},
		"click_count": integer,
		"modifiers":   strings,
		"steps":       integer,
		"text":        str,
		"clear":       boolean,
		"key":         str,
		"value":       str,
		"values":      strings,
		"label":       str,
		"index":       integer,
		"state":       str,
		"url_pattern": str,
		"timeout_ms":  integer,
	}}
	batchSteps = Property{Type: "array", Items: &batchStep}
)

var Tools = []Tool{
	tool("list_brands", "brands.list", "List browser brands and their agent access policies and status.", false, nil, nil),
	tool("session_start", "session.start", "Start an agent session for a brand.", false, []string{"brand"}, map[string]Property{
		"brand": str, "allowed_origins": strings, "ttl_ms": integer, "client_name": str,
	}),
	tool("session_status", "session.status", "Get session status, tabs, dialogs, and staged assets.", true, nil, nil),
	tool("session_stop", "session.stop", "Stop the agent session and release its tabs.", true, nil, nil),
	tool("open_tab", "tab.open", "Open a tab at a URL in the agent session, optionally blocking media to reduce bandwidth.", true, []string{"url"}, map[string]Property{
		"url": str, "viewport": {Type: "object", Properties: map[string]Property{"width": integer, "height": integer}, Required: []string{"width", "height"}}, "block_media": boolean,
	}),
	tool("list_tabs", "tab.list", "List tabs in the agent session.", true, nil, nil),
	tool("close_tab", "tab.close", "Close an agent-owned tab in the agent session.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str,
	}),
	tool("release_tab", "tab.release", "Return a user-shared tab to the user without closing it.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str,
	}),
	tool("navigate", "tab.navigate", "Go to a URL or navigate the tab's history.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "url": str, "action": {Type: "string", Enum: []string{"goto", "back", "forward", "reload"}},
	}),
	tool("snapshot", "page.snapshot", "Get the tab's accessibility tree and element references, optionally as a diff. Use the compact format and max_nodes to bound large trees; prefer extract when reading page content.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "scope_ref": str, "interactive_only": boolean, "diff_from_gen": integer,
		"format": {Type: "string", Enum: []string{"json", "compact"}}, "max_nodes": integer,
	}),
	tool("extract", "page.extract", "Extract markdown, links, forms, tables, or text from the tab's live browser context. Prefer this over a full snapshot when reading page content.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "mode": {Type: "string", Enum: []string{"markdown", "links", "forms", "tables", "text", "all"}}, "scope_ref": str, "max_chars": integer,
	}),
	tool("brand_fetch", "page.fetch", "Fetch a URL through the tab using the browser's cookies and cache. Prefer this for cookie/cache-backed requests.", true, []string{"tab_id", "url"}, map[string]Property{
		"tab_id": str, "url": str, "method": {Type: "string", Enum: []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"}},
		"headers": object, "body": str, "cache": {Type: "string", Enum: []string{"default", "force-cache", "no-cache", "reload"}},
		"response_type": {Type: "string", Enum: []string{"text", "json", "headers_only"}}, "max_bytes": integer,
	}),
	tool("screenshot", "page.screenshot", "Capture an image of the tab or a referenced element.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "ref": str, "annotate": boolean, "format": {Type: "string", Enum: []string{"png", "webp"}}, "quality": number,
	}),
	tool("click", "input.click", "Click an element reference or viewport coordinates.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "ref": str, "x": number, "y": number, "button": str, "click_count": integer, "modifiers": strings,
	}),
	tool("hover", "input.hover", "Move the pointer to an element reference or viewport coordinates.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "ref": str, "x": number, "y": number, "steps": integer,
	}),
	tool("drag", "input.drag", "Drag between element references or viewport coordinates.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "from_ref": str, "from_x": number, "from_y": number, "to_ref": str, "to_x": number, "to_y": number, "steps": integer,
	}),
	tool("scroll", "input.scroll", "Scroll the tab at an element reference or viewport coordinates.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "ref": str, "x": number, "y": number, "delta_x": number, "delta_y": number,
	}),
	tool("fill", "input.fill", "Set the text of a referenced input.", true, []string{"tab_id", "ref", "text"}, map[string]Property{
		"tab_id": str, "ref": str, "text": str, "clear": boolean,
	}),
	tool("insert_text", "input.insert_text", "Insert text at the focus or in a referenced element.", true, []string{"tab_id", "text"}, map[string]Property{
		"tab_id": str, "ref": str, "text": str,
	}),
	tool("press_key", "input.press_key", "Press a key with optional modifiers.", true, []string{"tab_id", "key"}, map[string]Property{
		"tab_id": str, "ref": str, "key": str, "modifiers": strings,
	}),
	tool("select_option", "input.select_option", "Select options by value, label, or index in a referenced select element.", true, []string{"tab_id", "ref"}, map[string]Property{
		"tab_id": str, "ref": str, "value": str, "label": str, "index": integer, "values": strings,
	}),
	tool("batch_actions", "input.batch", "Run multiple input actions in one call. Prefer this for multi-step interactions and use snapshot_after to inspect the final state efficiently.", true, []string{"tab_id", "steps"}, map[string]Property{
		"tab_id": str, "steps": batchSteps, "timeout_ms": integer, "continue_on_error": boolean, "snapshot_after": boolean, "interactive_only": boolean,
	}),
	tool("upload_file", "file.upload", "Upload staged assets or paths from the session's upload root.", true, []string{"tab_id", "ref"}, map[string]Property{
		"tab_id": str, "ref": str, "asset_ids": strings, "paths": strings,
	}),
	tool("wait_for", "page.wait_for", "Wait for a page condition such as an element state, text, or URL.", true, []string{"tab_id"}, map[string]Property{
		"tab_id": str, "ref": str, "text": str, "url_pattern": str, "state": str, "value": str, "timeout_ms": integer,
	}),
	tool("handle_dialog", "dialog.handle", "Accept or dismiss a pending browser dialog.", true, []string{"tab_id", "accept"}, map[string]Property{
		"tab_id": str, "dialog_id": str, "accept": boolean, "prompt_text": str,
	}),
	tool("request_human_handoff", "handoff.request", "Ask a human to take over an agent tab.", true, []string{"tab_id", "reason"}, map[string]Property{
		"tab_id": str, "reason": str, "wait": boolean, "timeout_ms": integer,
	}),
}

func Lookup(name string) (Tool, bool) {
	for _, t := range Tools {
		if t.Name == name {
			return t, true
		}
	}
	return Tool{}, false
}

// PrepareCall gives Gecko an absolute batch deadline that includes time spent
// queued, and leaves the transport time to receive the terminal result.
func PrepareCall(ctx context.Context, method string, args map[string]json.RawMessage) (context.Context, context.CancelFunc) {
	if method == "input.batch" {
		ms := int64(60000)
		if raw := args["timeout_ms"]; raw != nil {
			var requested int64
			if json.Unmarshal(raw, &requested) == nil && requested > 0 && requested <= 120000 {
				ms = requested
			}
		}
		deadline := time.Now().Add(time.Duration(ms) * time.Millisecond)
		buffer := 5 * time.Second
		if parent, ok := ctx.Deadline(); ok {
			remaining := time.Until(parent)
			buffer = min(buffer, max(remaining, 0)/4)
			if limit := parent.Add(-buffer); limit.Before(deadline) {
				deadline = limit
			}
		}
		args["deadline_ms"], _ = json.Marshal(deadline.UnixMilli())
		return context.WithDeadline(ctx, deadline.Add(buffer))
	}
	return context.WithTimeout(ctx, callTimeout(args))
}

func callTimeout(args map[string]json.RawMessage) time.Duration {
	const defaultTimeout = 60 * time.Second
	var ms int64
	if json.Unmarshal(args["timeout_ms"], &ms) == nil &&
		ms > 0 && ms < (1<<63-1)/int64(time.Millisecond)-5000 {
		return max(defaultTimeout, time.Duration(ms)*time.Millisecond+5*time.Second)
	}
	return defaultTimeout
}

type SessionHandle struct {
	ID    string `json:"session_id"`
	Token string `json:"session_token"`
}

type Screenshot struct {
	MIMEType string `json:"mime_type"`
	Base64   string `json:"data_base64"`
}
