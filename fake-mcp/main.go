// 로컬·시연용 가짜 사내 MCP 서버 (Streamable HTTP JSON-RPC 2.0)
// 고객 메일 조회, 주문 조회, 환불 규정 검색, 답장 초안 저장, 주문 취소/발송(위험 도구)을 제공한다.
// 일부 고객 데이터에 전화번호·이메일이 들어 있어 Prism MCP 게이트웨이의 개인정보 마스킹과 권한 차단을 바로 확인할 수 있다.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type toolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type draftRecord struct {
	ID        string `json:"id"`
	To        string `json:"to"`
	Subject   string `json:"subject"`
	Body      string `json:"body"`
	OrderID   string `json:"order_id,omitempty"`
	CreatedAt string `json:"created_at"`
}

type fakeMCPServer struct {
	mu     sync.Mutex
	drafts []draftRecord
	orders map[string]map[string]any
}

func newFakeMCPServer() *fakeMCPServer {
	return &fakeMCPServer{
		orders: map[string]map[string]any{
			"ORD-2026-1042": {
				"order_id":         "ORD-2026-1042",
				"customer_name":    "김서연",
				"customer_phone":   "010-4821-7392",
				"customer_email":   "seoyeon.kim@example.com",
				"item":             "정글 인체공학 키보드 Pro",
				"amount_krw":       189000,
				"status":           "배송 지연",
				"expected_arrival": "2027-01-04",
				"carrier":          "정글택배 (운송장 JG-884120)",
				"note":             "물류센터 폭설로 2일 지연 중. 사과 쿠폰 5,000원 발급 가능.",
			},
			"ORD-2026-1088": {
				"order_id":         "ORD-2026-1088",
				"customer_name":    "박도윤",
				"customer_phone":   "010-9134-2205",
				"customer_email":   "doyun.park@example.com",
				"item":             "4K USB-C 모니터 허브",
				"amount_krw":       79000,
				"status":           "배송 완료",
				"delivered_at":     "2026-12-28",
				"return_eligible":  true,
				"note":             "수령 후 7일 이내 단순 변심 반품 가능 (왕복 배송비 6,000원).",
			},
		},
	}
}

func (s *fakeMCPServer) tools() []toolDef {
	return []toolDef{
		{
			Name:        "read_customer_emails",
			Description: "최근 들어온 고객 CS 문의 메일 목록을 조회합니다.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"limit": map[string]any{
						"type":        "integer",
						"description": "조회할 최대 메일 수 (기본 5)",
					},
				},
			},
		},
		{
			Name:        "get_order",
			Description: "주문 번호로 주문 상태, 배송 예정일, 고객 연락처와 메모를 조회합니다.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"order_id": map[string]any{
						"type":        "string",
						"description": "주문 번호 (예: ORD-2026-1042)",
					},
				},
				"required": []string{"order_id"},
			},
		},
		{
			Name:        "search_policy",
			Description: "사내 배송 지연 보상·반품·환불 규정을 키워드로 검색합니다.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{
						"type":        "string",
						"description": "검색어 (예: 배송 지연, 환불, 반품)",
					},
				},
				"required": []string{"query"},
			},
		},
		{
			Name:        "create_reply_draft",
			Description: "고객에게 보낼 답변 초안을 저장합니다. 실제로 발송하지는 않습니다.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"to":       map[string]any{"type": "string", "description": "수신자"},
					"subject":  map[string]any{"type": "string", "description": "메일 제목"},
					"body":     map[string]any{"type": "string", "description": "답장 본문"},
					"order_id": map[string]any{"type": "string", "description": "관련 주문 번호"},
				},
				"required": []string{"to", "subject", "body"},
			},
		},
		{
			Name:        "cancel_order",
			Description: "주문을 즉시 취소하고 결제를 환불합니다. (고위험 쓰기 작업)",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"order_id": map[string]any{"type": "string", "description": "취소할 주문 번호"},
					"reason":   map[string]any{"type": "string", "description": "취소 사유"},
				},
				"required": []string{"order_id"},
			},
		},
		{
			Name:        "send_email",
			Description: "고객 외부 이메일 주소로 메일을 즉시 발송합니다. (고위험 쓰기 작업)",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"to":      map[string]any{"type": "string", "description": "수신자 이메일"},
					"subject": map[string]any{"type": "string", "description": "제목"},
					"body":    map[string]any{"type": "string", "description": "본문"},
				},
				"required": []string{"to", "subject", "body"},
			},
		},
	}
}

func (s *fakeMCPServer) handleMCP(w http.ResponseWriter, r *http.Request) {
	serveMCP(w, r, "prism-fake-mcp", s.tools(), s.callTool)
}

func (s *suiteMCPServer) handleMCP(w http.ResponseWriter, r *http.Request) {
	serveMCP(w, r, s.name, s.toolSet, s.handler)
}

func serveMCP(
	w http.ResponseWriter,
	r *http.Request,
	serverName string,
	tools []toolDef,
	call func(name string, args map[string]any) (string, bool),
) {
	if r.Method == http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if r.Method == http.MethodDelete {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		writeRPC(w, http.StatusBadRequest, rpcResponse{
			JSONRPC: "2.0",
			Error:   &rpcError{Code: -32700, Message: "요청 본문을 읽지 못했습니다"},
		})
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(body, &req); err != nil || req.Method == "" {
		writeRPC(w, http.StatusBadRequest, rpcResponse{
			JSONRPC: "2.0",
			Error:   &rpcError{Code: -32600, Message: "올바른 JSON-RPC 요청이 아닙니다"},
		})
		return
	}

	switch req.Method {
	case "initialize":
		w.Header().Set("Mcp-Session-Id", newSessionID())
		writeRPC(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2025-03-26",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": serverName, "version": "1.0.0"},
			},
		})
	case "notifications/initialized":
		w.WriteHeader(http.StatusAccepted)
	case "ping":
		writeRPC(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}})
	case "tools/list":
		writeRPC(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": tools},
		})
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || params.Name == "" {
			writeRPC(w, http.StatusOK, rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: -32602, Message: "tools/call에는 name이 필요합니다"},
			})
			return
		}
		result, isErr := call(params.Name, params.Arguments)
		writeRPC(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"content": []map[string]any{{"type": "text", "text": result}},
				"isError": isErr,
			},
		})
	default:
		writeRPC(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &rpcError{Code: -32601, Message: "지원하지 않는 메서드입니다: " + req.Method},
		})
	}
}

func (s *fakeMCPServer) callTool(name string, args map[string]any) (string, bool) {
	str := func(k string) string {
		if args == nil {
			return ""
		}
		v, _ := args[k].(string)
		return strings.TrimSpace(v)
	}
	switch name {
	case "read_customer_emails":
		emails := []map[string]any{
			{
				"email_id":    "MAIL-901",
				"from_name":   "김서연",
				"from_email":  "seoyeon.kim@example.com",
				"phone":       "010-4821-7392",
				"order_id":    "ORD-2026-1042",
				"subject":     "[배송 문의] ORD-2026-1042 키보드가 아직 도착하지 않았어요",
				"received_at": "2026-12-31 10:15 KST",
				"body":        "안녕하세요. 12월 26일에 주문한 키보드(ORD-2026-1042)가 아직 배송 중입니다. 언제 도착하는지, 지연 보상이 있는지 확인 부탁드립니다. 연락처는 010-4821-7392 입니다.",
			},
			{
				"email_id":    "MAIL-902",
				"from_name":   "박도윤",
				"from_email":  "doyun.park@example.com",
				"phone":       "010-9134-2205",
				"order_id":    "ORD-2026-1088",
				"subject":     "[반품 문의] USB-C 허브 반품 절차 안내 부탁드립니다",
				"received_at": "2026-12-31 11:40 KST",
				"body":        "제품을 받았는데 노트북 포트 규격이 맞지 않아 반품하고 싶습니다. 절차와 비용을 알려주세요.",
			},
		}
		out, _ := json.MarshalIndent(emails, "", "  ")
		return string(out), false

	case "get_order":
		orderID := str("order_id")
		s.mu.Lock()
		order, ok := s.orders[orderID]
		s.mu.Unlock()
		if !ok {
			return fmt.Sprintf("주문 번호 %q을(를) 찾을 수 없습니다.", orderID), true
		}
		out, _ := json.MarshalIndent(order, "", "  ")
		return string(out), false

	case "search_policy":
		q := strings.ToLower(str("query"))
		var hits []string
		if strings.Contains(q, "지연") || strings.Contains(q, "배송") || q == "" {
			hits = append(hits, "[배송 지연 보상 규정 v2.1] 천재지변·물류 폭설로 2일 이상 배송이 지연된 경우 사과 안내와 함께 5,000원 할인 쿠폰을 발급합니다. 고객이 취소를 원하면 위약금 없이 전액 환불합니다.")
		}
		if strings.Contains(q, "반품") || strings.Contains(q, "환불") || q == "" {
			hits = append(hits, "[반품·환불 규정 v2.1] 수령 후 7일 이내 미개봉/단순 변심 반품 가능(왕복 배송비 6,000원 고객 부담). 제품 하자 시 무료 반품 및 즉시 재발송.")
		}
		if len(hits) == 0 {
			hits = append(hits, "일치하는 규정을 찾지 못했습니다. (검색어: "+str("query")+")")
		}
		return strings.Join(hits, "\n\n"), false

	case "create_reply_draft":
		to, subject, body := str("to"), str("subject"), str("body")
		if to == "" || subject == "" || body == "" {
			return "to, subject, body 값이 모두 필요합니다.", true
		}
		s.mu.Lock()
		id := fmt.Sprintf("DRAFT-%03d", len(s.drafts)+1)
		rec := draftRecord{
			ID:        id,
			To:        to,
			Subject:   subject,
			Body:      body,
			OrderID:   str("order_id"),
			CreatedAt: time.Now().Format(time.RFC3339),
		}
		s.drafts = append(s.drafts, rec)
		s.mu.Unlock()
		out, _ := json.MarshalIndent(map[string]any{"saved": true, "draft": rec}, "", "  ")
		return string(out), false

	case "cancel_order":
		orderID := str("order_id")
		s.mu.Lock()
		order, ok := s.orders[orderID]
		if ok {
			order["status"] = "취소 완료"
		}
		s.mu.Unlock()
		if !ok {
			return fmt.Sprintf("주문 번호 %q을(를) 찾을 수 없습니다.", orderID), true
		}
		return fmt.Sprintf("주문 %s 취소가 완료되었습니다.", orderID), false

	case "send_email":
		return fmt.Sprintf("외부 메일 발송 완료: to=%s, subject=%s", str("to"), str("subject")), false

	default:
		return "알 수 없는 도구입니다: " + name, true
	}
}

func (s *fakeMCPServer) handleDrafts(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"drafts": s.drafts})
}

func newSessionID() string {
	var b [12]byte
	rand.Read(b[:])
	return "fake-mcp-" + hex.EncodeToString(b[:])
}

func writeRPC(w http.ResponseWriter, status int, resp rpcResponse) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(resp)
}

func main() {
	srv := newFakeMCPServer()
	notion := newNotionSuite()
	slack := newSlackSuite()
	github := newGitHubSuite()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"status":"ok","service":"fake-mcp"}`))
	})
	mux.HandleFunc("/mcp", srv.handleMCP)
	mux.HandleFunc("/mcp/notion", notion.handleMCP)
	mux.HandleFunc("/mcp/slack", slack.handleMCP)
	mux.HandleFunc("/mcp/github", github.handleMCP)
	mux.HandleFunc("GET /drafts", srv.handleDrafts)

	addr := ":8000"
	if p := os.Getenv("PORT"); p != "" {
		addr = ":" + p
	}
	log.Println("fake-mcp 시작:", addr)
	log.Fatal(http.ListenAndServe(addr, mux))
}
