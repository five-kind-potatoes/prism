package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFakeMCPProtocolAndTools(t *testing.T) {
	srv := newFakeMCPServer()
	mux := http.NewServeMux()
	mux.HandleFunc("/mcp", srv.handleMCP)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	post := func(payload map[string]any) (*http.Response, rpcResponse) {
		t.Helper()
		b, _ := json.Marshal(payload)
		resp, err := http.Post(ts.URL+"/mcp", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("POST /mcp 실패: %v", err)
		}
		var out rpcResponse
		if resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
				t.Fatalf("응답 JSON 해석 실패: %v", err)
			}
		}
		resp.Body.Close()
		return resp, out
	}

	// 1. initialize
	resp, initRes := post(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize"})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Mcp-Session-Id") == "" {
		t.Fatalf("initialize 응답 이상: status=%d session=%q", resp.StatusCode, resp.Header.Get("Mcp-Session-Id"))
	}
	if initRes.Error != nil {
		t.Fatalf("initialize 오류: %+v", initRes.Error)
	}

	// 2. notifications/initialized -> 202
	resp, _ = post(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("notifications/initialized status=%d, want 202", resp.StatusCode)
	}

	// 3. tools/list
	_, listRes := post(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	if listRes.Error != nil {
		t.Fatalf("tools/list 오류: %+v", listRes.Error)
	}
	raw, _ := json.Marshal(listRes.Result)
	if !strings.Contains(string(raw), "read_customer_emails") || !strings.Contains(string(raw), "cancel_order") {
		t.Fatalf("기대한 도구가 없음: %s", raw)
	}

	// 4. tools/call get_order
	_, callRes := post(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params":  map[string]any{"name": "get_order", "arguments": map[string]any{"order_id": "ORD-2026-1042"}},
	})
	raw, _ = json.Marshal(callRes.Result)
	if !strings.Contains(string(raw), "010-4821-7392") || !strings.Contains(string(raw), "배송 지연") {
		t.Fatalf("get_order 결과 이상: %s", raw)
	}

	// 5. tools/call create_reply_draft
	_, draftRes := post(map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "create_reply_draft",
			"arguments": map[string]any{
				"to":       "seoyeon.kim@example.com",
				"subject":  "배송 지연 사과 안내",
				"body":     "5,000원 쿠폰을 발급해 드렸습니다.",
				"order_id": "ORD-2026-1042",
			},
		},
	})
	raw, _ = json.Marshal(draftRes.Result)
	if !strings.Contains(string(raw), "DRAFT-001") {
		t.Fatalf("create_reply_draft 결과 이상: %s", raw)
	}
}
