package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	mcpProtocolVersion  = "2025-03-26"
	maxMCPResponseBytes = 10 << 20 // 10MB
	defaultMCPTimeout   = 30 * time.Second
)

type mcpRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  any             `json:"params,omitempty"`
}

type mcpRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *mcpRPCError    `json:"error,omitempty"`
}

type mcpRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

type mcpTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema,omitempty"`
	Annotations json.RawMessage `json:"annotations,omitempty"`
}

type mcpCallResult struct {
	Content           []json.RawMessage `json:"content"`
	IsError           bool              `json:"isError,omitempty"`
	StructuredContent json.RawMessage   `json:"structuredContent,omitempty"`
}

// mcpHTTPClient는 Streamable HTTP(JSON 및 SSE 응답) 규격으로 사내·외부 MCP 서버(GitHub, Notion 등)를 호출한다.
type mcpHTTPClient struct {
	httpClient *http.Client
	mu         sync.Mutex
	sessions   map[string]string // serverKey -> Mcp-Session-Id
	seq        atomic.Int64
}

func newMCPHTTPClient() *mcpHTTPClient {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 50
	transport.DialContext = (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	return &mcpHTTPClient{
		httpClient: &http.Client{
			Transport: transport,
			// 리다이렉트를 따라가면 업스트림 Bearer 토큰(GitHub PAT 등)이 다른 호스트로 유출될 수 있어 차단한다.
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		sessions: map[string]string{},
	}
}

func (c *mcpHTTPClient) serverKey(srv mcpServer) string {
	h := sha256.Sum256([]byte(srv.URL + "\x00" + srv.AuthType + "\x00" + srv.AuthHeaderName + "\x00" + srv.Token))
	return hex.EncodeToString(h[:16])
}

func (c *mcpHTTPClient) nextID() json.RawMessage {
	id := c.seq.Add(1)
	return json.RawMessage(fmt.Sprintf("%d", id))
}

func (c *mcpHTTPClient) getSession(key string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sessions[key]
}

func (c *mcpHTTPClient) setSession(key, sid string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if sid == "" {
		delete(c.sessions, key)
	} else {
		c.sessions[key] = sid
	}
}

// initialize는 외부 MCP 서버(GitHub, Notion 등)와 Streamable HTTP 세션을 연다.
func (c *mcpHTTPClient) initialize(ctx context.Context, srv mcpServer) (string, error) {
	key := c.serverKey(srv)
	req := mcpRPCRequest{
		JSONRPC: "2.0",
		ID:      c.nextID(),
		Method:  "initialize",
		Params: map[string]any{
			"protocolVersion": mcpProtocolVersion,
			"capabilities":    map[string]any{},
			"clientInfo": map[string]any{
				"name":    "prism-mcp-gateway",
				"version": "1.0.0",
			},
		},
	}
	resp, sid, status, err := c.postRPC(ctx, srv, "", req)
	if err != nil {
		return "", err
	}
	if status < 200 || status >= 300 {
		return "", fmt.Errorf("MCP initialize 실패 (HTTP %d)", status)
	}
	if resp.Error != nil {
		return "", fmt.Errorf("MCP initialize 오류 (%d): %s", resp.Error.Code, resp.Error.Message)
	}
	if sid != "" {
		c.setSession(key, sid)
	}
	// 표준 핸드셰이크 마무리 알림 (실패해도 일부 서버는 무시 가능하므로 오류로 중단하지 않는다)
	_, _, _, _ = c.postRPC(ctx, srv, sid, mcpRPCRequest{
		JSONRPC: "2.0",
		Method:  "notifications/initialized",
	})
	return sid, nil
}

func (c *mcpHTTPClient) ensureSession(ctx context.Context, srv mcpServer) (string, error) {
	key := c.serverKey(srv)
	if sid := c.getSession(key); sid != "" {
		return sid, nil
	}
	return c.initialize(ctx, srv)
}

func (c *mcpHTTPClient) callRPC(ctx context.Context, srv mcpServer, method string, params any) (mcpRPCResponse, error) {
	timeout := defaultMCPTimeout
	if srv.TimeoutMS >= 1000 {
		timeout = time.Duration(srv.TimeoutMS) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	sid, err := c.ensureSession(ctx, srv)
	if err != nil {
		return mcpRPCResponse{}, err
	}

	req := mcpRPCRequest{
		JSONRPC: "2.0",
		ID:      c.nextID(),
		Method:  method,
		Params:  params,
	}
	resp, newSID, status, err := c.postRPC(ctx, srv, sid, req)
	if err != nil {
		return mcpRPCResponse{}, err
	}
	if newSID != "" {
		c.setSession(c.serverKey(srv), newSID)
	}
	// 상태가 있는 외부 MCP 서버에서 세션이 만료(404/400)되면 1회 재초기화 후 다시 시도한다.
	if (status == http.StatusNotFound || status == http.StatusBadRequest) && sid != "" {
		c.setSession(c.serverKey(srv), "")
		sid, err = c.initialize(ctx, srv)
		if err != nil {
			return mcpRPCResponse{}, err
		}
		req.ID = c.nextID()
		resp, newSID, status, err = c.postRPC(ctx, srv, sid, req)
		if err != nil {
			return mcpRPCResponse{}, err
		}
		if newSID != "" {
			c.setSession(c.serverKey(srv), newSID)
		}
	}
	if status < 200 || status >= 300 {
		if resp.Error != nil {
			return resp, fmt.Errorf("MCP 서버 오류 (HTTP %d): %s", status, resp.Error.Message)
		}
		return mcpRPCResponse{}, fmt.Errorf("MCP 서버가 HTTP %d를 반환했습니다", status)
	}
	return resp, nil
}

func (c *mcpHTTPClient) listTools(ctx context.Context, srv mcpServer) ([]mcpTool, error) {
	resp, err := c.callRPC(ctx, srv, "tools/list", map[string]any{})
	if err != nil {
		return nil, err
	}
	if resp.Error != nil {
		return nil, fmt.Errorf("tools/list 오류 (%d): %s", resp.Error.Code, resp.Error.Message)
	}
	var parsed struct {
		Tools []mcpTool `json:"tools"`
	}
	if err := json.Unmarshal(resp.Result, &parsed); err != nil {
		return nil, fmt.Errorf("tools/list 응답 형식이 올바르지 않습니다: %w", err)
	}
	return parsed.Tools, nil
}

func (c *mcpHTTPClient) callTool(ctx context.Context, srv mcpServer, toolName string, args json.RawMessage) (mcpCallResult, error) {
	if len(bytes.TrimSpace(args)) == 0 {
		args = json.RawMessage(`{}`)
	}
	resp, err := c.callRPC(ctx, srv, "tools/call", map[string]any{
		"name":      toolName,
		"arguments": args,
	})
	if err != nil {
		return mcpCallResult{}, err
	}
	if resp.Error != nil {
		return mcpCallResult{}, fmt.Errorf("도구 실행 오류 (%d): %s", resp.Error.Code, resp.Error.Message)
	}
	var out mcpCallResult
	if err := json.Unmarshal(resp.Result, &out); err != nil {
		return mcpCallResult{}, fmt.Errorf("tools/call 응답 형식이 올바르지 않습니다: %w", err)
	}
	return out, nil
}

func (c *mcpHTTPClient) postRPC(ctx context.Context, srv mcpServer, sessionID string, req mcpRPCRequest) (mcpRPCResponse, string, int, error) {
	payload, err := json.Marshal(req)
	if err != nil {
		return mcpRPCResponse{}, "", 0, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, bytes.NewReader(payload))
	if err != nil {
		return mcpRPCResponse{}, "", 0, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json, text/event-stream")
	httpReq.Header.Set("MCP-Protocol-Version", mcpProtocolVersion)
	if sessionID != "" {
		httpReq.Header.Set("Mcp-Session-Id", sessionID)
	}
	for k, v := range srv.ExtraHeaders {
		key := strings.TrimSpace(k)
		if key == "" || strings.EqualFold(key, "Authorization") || strings.EqualFold(key, "Host") {
			continue
		}
		httpReq.Header.Set(key, v)
	}
	switch srv.AuthType {
	case "bearer":
		if srv.Token != "" {
			httpReq.Header.Set("Authorization", "Bearer "+srv.Token)
		}
	case "header":
		if srv.Token != "" && strings.TrimSpace(srv.AuthHeaderName) != "" {
			httpReq.Header.Set(strings.TrimSpace(srv.AuthHeaderName), srv.Token)
		}
	}

	httpResp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return mcpRPCResponse{}, "", 0, err
	}
	defer httpResp.Body.Close()

	respSession := strings.TrimSpace(httpResp.Header.Get("Mcp-Session-Id"))
	// 알림(notifications/*)은 202 Accepted와 빈 본문이 정상이다.
	if len(req.ID) == 0 || httpResp.StatusCode == http.StatusAccepted || httpResp.StatusCode == http.StatusNoContent {
		io.Copy(io.Discard, io.LimitReader(httpResp.Body, 4096))
		return mcpRPCResponse{}, respSession, httpResp.StatusCode, nil
	}

	body, err := io.ReadAll(io.LimitReader(httpResp.Body, maxMCPResponseBytes))
	if err != nil {
		return mcpRPCResponse{}, respSession, httpResp.StatusCode, err
	}

	contentType := strings.ToLower(httpResp.Header.Get("Content-Type"))
	if strings.Contains(contentType, "text/event-stream") {
		rpcResp, parseErr := parseMCPSSE(body, req.ID)
		return rpcResp, respSession, httpResp.StatusCode, parseErr
	}

	if len(bytes.TrimSpace(body)) == 0 {
		return mcpRPCResponse{}, respSession, httpResp.StatusCode, nil
	}
	var rpcResp mcpRPCResponse
	if err := json.Unmarshal(body, &rpcResp); err != nil {
		// HTTP 오류 페이지(HTML/텍스트)일 때도 상태 코드를 보존해 상위에서 처리한다.
		if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
			return mcpRPCResponse{}, respSession, httpResp.StatusCode, nil
		}
		return mcpRPCResponse{}, respSession, httpResp.StatusCode, fmt.Errorf("MCP JSON 응답 해석 실패: %w", err)
	}
	return rpcResp, respSession, httpResp.StatusCode, nil
}

// parseMCPSSE는 Streamable HTTP 서버(GitHub, Notion 등)가 text/event-stream으로 돌려준 JSON-RPC 응답을 꺼낸다.
func parseMCPSSE(body []byte, wantID json.RawMessage) (mcpRPCResponse, error) {
	scanner := bufio.NewScanner(bytes.NewReader(body))
	scanner.Buffer(make([]byte, 64*1024), maxMCPResponseBytes)

	var dataLines []string
	var lastResp *mcpRPCResponse

	flushEvent := func() *mcpRPCResponse {
		if len(dataLines) == 0 {
			return nil
		}
		joined := strings.TrimSpace(strings.Join(dataLines, "\n"))
		dataLines = nil
		if joined == "" {
			return nil
		}
		var msg mcpRPCResponse
		if json.Unmarshal([]byte(joined), &msg) != nil {
			return nil
		}
		if len(msg.ID) == 0 {
			// 서버 알림 메시지는 건너뛴다
			return nil
		}
		cp := msg
		lastResp = &cp
		if bytes.Equal(bytes.TrimSpace(msg.ID), bytes.TrimSpace(wantID)) {
			return &cp
		}
		return nil
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if matched := flushEvent(); matched != nil {
				return *matched, nil
			}
			continue
		}
		if strings.HasPrefix(line, "data:") {
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	if matched := flushEvent(); matched != nil {
		return *matched, nil
	}
	if lastResp != nil {
		return *lastResp, nil
	}
	return mcpRPCResponse{}, errors.New("SSE 응답에서 JSON-RPC 결과를 찾지 못했습니다")
}
