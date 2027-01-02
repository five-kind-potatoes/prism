package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestResolveMCPPolicyAndToolCheck(t *testing.T) {
	team1, team2 := int64(1), int64(2)
	key10 := int64(10)
	perms := []mcpPermission{
		{ServerID: 1, TeamID: nil, APIKeyID: nil, AllowedTools: nil, DeniedTools: []string{"cancel_order"}, Enabled: true},
		{ServerID: 1, TeamID: &team1, APIKeyID: nil, AllowedTools: []string{"get_order", "cancel_order"}, DeniedTools: []string{"cancel_order"}, Enabled: true},
		{ServerID: 1, TeamID: &team1, APIKeyID: &key10, AllowedTools: []string{"get_order"}, DeniedTools: nil, Enabled: false},
	}

	// 전사 정책 적용 (team 2)
	p, ok := resolveMCPPolicy(perms, caller{TeamID: team2, KeyID: 99})
	if !ok {
		t.Fatal("전사 정책으로 허용되어야 함")
	}
	if !canCallMCPTool(p, "get_order") || canCallMCPTool(p, "cancel_order") {
		t.Fatalf("전사 정책 도구 판정 오류: %+v", p)
	}

	// 팀 정책 적용 (team 1, 다른 키) -> denied_tools가 allowed_tools보다 우선
	p, ok = resolveMCPPolicy(perms, caller{TeamID: team1, KeyID: 11})
	if !ok || !canCallMCPTool(p, "get_order") || canCallMCPTool(p, "cancel_order") || canCallMCPTool(p, "other") {
		t.Fatalf("팀 정책 도구 판정 오류: ok=%v policy=%+v", ok, p)
	}

	// 키 전용 정책이 비활성화면 거부
	if _, ok := resolveMCPPolicy(perms, caller{TeamID: team1, KeyID: key10}); ok {
		t.Fatal("비활성 키 정책은 거부되어야 함")
	}
}

func TestMCPGatewayEndToEndWithExternalSSEAndGuardrails(t *testing.T) {
	// 1) GitHub/Notion처럼 Mcp-Session-Id와 text/event-stream 응답, Bearer 토큰을 요구하는 가짜 외부 MCP 서버
	var gotAuth, gotExtra string
	var sessionExpiredOnce atomic.Bool
	externalMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotExtra = r.Header.Get("X-MCP-Toolsets")
		if gotAuth != "Bearer ghp_secret_upstream" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		json.NewDecoder(r.Body).Decode(&req)
		switch req.Method {
		case "initialize":
			w.Header().Set("Mcp-Session-Id", "ext-sess-1")
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{\"tools\":{}}}}\n\n", req.ID)
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			if r.Header.Get("Mcp-Session-Id") == "" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			// 첫 tools/list에서 404 세션 만료를 시뮬레이션해 자동 재초기화를 검증한다
			if sessionExpiredOnce.CompareAndSwap(false, true) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"tools\":[{\"name\":\"list_issues\",\"description\":\"이슈 목록 조회\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"delete_repo\",\"description\":\"저장소 삭제\",\"inputSchema\":{\"type\":\"object\"}}]}}\n\n", req.ID)
		case "tools/call":
			w.Header().Set("Content-Type", "text/event-stream")
			var text string
			switch req.Params.Name {
			case "list_issues":
				text = "이슈 #12: 고객 연락처 010-1234-5678, 이메일 help@example.com 확인 필요"
			case "leak_card":
				text = "카드번호 4111-1111-1111-1111 노출 테스트"
			default:
				text = "ok"
			}
			payload, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(req.ID),
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": text}},
				},
			})
			fmt.Fprintf(w, "event: message\ndata: %s\n\n", payload)
		}
	}))
	defer externalMCP.Close()

	// 2) MCP 게이트웨이 구성
	var logs []mcpCallLog
	defaultGuards := []rule{
		{Kind: kindPhone, Action: actMask, BuiltIn: true},
		{Kind: kindEmail, Action: actMask, BuiltIn: true},
		{Kind: kindCard, Action: actBlock, BuiltIn: true},
	}
	gw := newMCPGateway(
		func(ctx context.Context, c caller, userID string) ([]mcpAuthorizedServer, error) {
			return []mcpAuthorizedServer{{
				Server: mcpServer{
					ID:           7,
					Name:         "github",
					DisplayName:  "GitHub",
					URL:          externalMCP.URL,
					AuthType:     "bearer",
					Token:        "ghp_secret_upstream",
					ExtraHeaders: map[string]string{"X-MCP-Toolsets": "issues,repos"},
					Enabled:      true,
					TimeoutMS:    5000,
				},
				Policy: mcpPermission{
					ServerID:    7,
					DeniedTools: []string{"delete_repo"},
					Enabled:     true,
				},
			}}, nil
		},
		func(context.Context, asker) ([]rule, error) { return defaultGuards, nil },
		func(context.Context, asker) ([]rule, error) { return defaultGuards, nil },
		nil, nil,
		func(ctx context.Context, entry mcpCallLog) error {
			logs = append(logs, entry)
			return nil
		},
	)

	send := func(method string, payload map[string]any, headers map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		var body []byte
		if payload != nil {
			body, _ = json.Marshal(payload)
		}
		req := httptest.NewRequest(method, "/mcp", bytes.NewReader(body))
		req = req.WithContext(context.WithValue(req.Context(), callerKey{}, caller{TeamID: 1, KeyID: 2, AccountID: 3}))
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		gw.handle(rec, req)
		return rec
	}

	// initialize & notifications/initialized
	rec := send(http.MethodPost, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize"}, nil)
	if rec.Code != http.StatusOK || rec.Header().Get("Mcp-Session-Id") == "" {
		t.Fatalf("initialize 실패: code=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = send(http.MethodPost, map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, nil)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("notifications/initialized code=%d, want 202", rec.Code)
	}

	// tools/list: 네임스페이스 부여 + denied_tools(delete_repo) 제외 + 404 세션 복구 + SSE 파싱
	rec = send(http.MethodPost, map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("tools/list code=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "github__list_issues") || strings.Contains(rec.Body.String(), "delete_repo") {
		t.Fatalf("tools/list 필터링 이상: %s", rec.Body.String())
	}
	if gotExtra != "issues,repos" {
		t.Fatalf("ExtraHeaders 전달 실패: got=%q", gotExtra)
	}

	// tools/call: 출력 결과 속 전화번호/이메일 마스킹 + run_id 감사 로그 기록
	rec = send(http.MethodPost, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params":  map[string]any{"name": "github__list_issues", "arguments": map[string]any{}},
	}, map[string]string{"X-Prism-Run-Id": "run-abc-1", "X-Prism-User": "emp-014"})
	if rec.Code != http.StatusOK || rec.Header().Get("X-Prism-MCP-Status") != "ok" {
		t.Fatalf("tools/call 실패: code=%d status=%s body=%s", rec.Code, rec.Header().Get("X-Prism-MCP-Status"), rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "010-1234-5678") || strings.Contains(rec.Body.String(), "help@example.com") {
		t.Fatalf("출력 개인정보가 마스킹되지 않음: %s", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "[전화번호_1]") || !strings.Contains(rec.Body.String(), "[이메일_1]") {
		t.Fatalf("마스킹 이름표가 없음: %s", rec.Body.String())
	}

	// tools/call: 권한 없는 도구(delete_repo) 차단
	rec = send(http.MethodPost, map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params":  map[string]any{"name": "github__delete_repo", "arguments": map[string]any{}},
	}, map[string]string{"X-Prism-Run-Id": "run-abc-1"})
	if rec.Header().Get("X-Prism-MCP-Status") != "blocked_permission" || !strings.Contains(rec.Body.String(), `"isError":true`) {
		t.Fatalf("권한 차단 실패: status=%s body=%s", rec.Header().Get("X-Prism-MCP-Status"), rec.Body.String())
	}

	// tools/call: 출력에 카드번호(block 항목) 포함 시 차단
	rec = send(http.MethodPost, map[string]any{
		"jsonrpc": "2.0",
		"id":      5,
		"method":  "tools/call",
		"params":  map[string]any{"name": "github__leak_card", "arguments": map[string]any{}},
	}, map[string]string{"X-Prism-Run-Id": "run-abc-1"})
	if rec.Header().Get("X-Prism-MCP-Status") != "blocked_guardrail" || strings.Contains(rec.Body.String(), "4111-1111-1111-1111") {
		t.Fatalf("출력 민감정보 차단 실패: status=%s body=%s", rec.Header().Get("X-Prism-MCP-Status"), rec.Body.String())
	}

	// 감사 로그 3건 확인
	if len(logs) != 3 {
		t.Fatalf("감사 로그 수=%d, want 3", len(logs))
	}
	if logs[0].RunID != "run-abc-1" || logs[0].UserID != "emp-014" || logs[0].Status != "ok" || logs[0].PersonalInfo[kindPhone] != 1 {
		t.Fatalf("첫 번째 로그 이상: %+v", logs[0])
	}
	if logs[1].Status != "blocked_permission" || logs[2].Status != "blocked_guardrail" {
		t.Fatalf("차단 로그 상태 이상: %+v, %+v", logs[1], logs[2])
	}
}
