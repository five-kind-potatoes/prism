package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const mcpNamespaceSep = "__"

type mcpGateway struct {
	client      *mcpHTTPClient
	listServers listMCPServersFunc
	loadRules   loadRules     // 도구에 보낼 값을 검사할 항목
	loadResults loadRules     // 도구의 결과를 검사할 항목
	ask         findPeople    // 이름과 주소를 찾는 모델. 채팅과 같은 inference-api다
	score       scoreQuestion // 기밀 점수를 매기는 모델
	saveLog     saveMCPLogFunc
	saving      sync.WaitGroup // 기밀 점수를 기다리느라 아직 저장하지 못한 기록
}

func newMCPGateway(list listMCPServersFunc, rules, results loadRules, ask findPeople, score scoreQuestion, save saveMCPLogFunc) *mcpGateway {
	return &mcpGateway{
		client:      newMCPHTTPClient(),
		listServers: list,
		loadRules:   rules,
		loadResults: results,
		ask:         ask,
		score:       score,
		saveLog:     save,
	}
}

// handle은 Claude Code, Codex, 사내 에이전트가 접속하는 Streamable HTTP MCP 엔드포인트(/mcp)다.
// requireKey 뒤에서 실행된다.
func (m *mcpGateway) handle(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		// 서버가 먼저 보내는 SSE 스트림은 쓰지 않으므로 MCP Streamable HTTP 규격에 따라 405를 반환한다.
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodPost:
		// 아래에서 처리한다
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		writeMCPRPC(w, http.StatusBadRequest, nil, nil, &mcpRPCError{Code: -32700, Message: "요청 본문을 읽지 못했습니다"})
		return
	}
	var req struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id,omitempty"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params,omitempty"`
	}
	if err := json.Unmarshal(body, &req); err != nil || req.Method == "" {
		writeMCPRPC(w, http.StatusBadRequest, nil, nil, &mcpRPCError{Code: -32600, Message: "올바른 MCP JSON-RPC 요청이 아닙니다"})
		return
	}

	// 알림(notifications/*)은 ID 없이 오며 202 Accepted로 응답한다.
	if len(req.ID) == 0 || strings.HasPrefix(req.Method, "notifications/") {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	switch req.Method {
	case "initialize":
		w.Header().Set("Mcp-Session-Id", "prism-mcp-"+newRequestID())
		writeMCPRPC(w, http.StatusOK, req.ID, map[string]any{
			"protocolVersion": mcpProtocolVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "prism-mcp-gateway",
				"version": "1.0.0",
			},
		}, nil)
	case "ping":
		writeMCPRPC(w, http.StatusOK, req.ID, map[string]any{}, nil)
	case "tools/list":
		m.handleListTools(w, r, req.ID)
	case "tools/call":
		m.handleCallTool(w, r, req.ID, req.Params)
	default:
		writeMCPRPC(w, http.StatusOK, req.ID, nil, &mcpRPCError{
			Code:    -32601,
			Message: "지원하지 않는 MCP 메서드입니다: " + req.Method,
		})
	}
}

func (m *mcpGateway) handleListTools(w http.ResponseWriter, r *http.Request, id json.RawMessage) {
	c := callerFrom(r.Context())
	userID := cleanHeaderLabel(r.Header.Get("X-Prism-User"))
	listCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	authorized, err := m.listServers(listCtx, c, userID)
	cancel()
	if err != nil {
		log.Printf("MCP 서버 목록 조회 실패: team=%d: %v", c.TeamID, err)
		writeMCPRPC(w, http.StatusServiceUnavailable, id, nil, &mcpRPCError{
			Code:    -32000,
			Message: "MCP 서버 설정을 불러오지 못했습니다",
		})
		return
	}

	type serverTools struct {
		tools []mcpTool
	}
	results := make([]serverTools, len(authorized))
	var wg sync.WaitGroup
	for i, item := range authorized {
		if item.Server.UserTokenMissing {
			continue
		}
		if item.Server.TokenErr != nil {
			log.Printf("MCP 서버 건너뜀(토큰 오류): server=%s", item.Server.Name)
			continue
		}
		wg.Add(1)
		go func(idx int, auth mcpAuthorizedServer) {
			defer wg.Done()
			tools, err := m.client.listTools(r.Context(), auth.Server)
			if err != nil {
				log.Printf("업스트림 MCP tools/list 실패: server=%s url=%s: %v", auth.Server.Name, auth.Server.URL, err)
				return
			}
			var filtered []mcpTool
			for _, t := range tools {
				if !canCallMCPTool(auth.Policy, t.Name) {
					continue
				}
				desc := t.Description
				if auth.Server.DisplayName != "" {
					if desc != "" {
						desc = fmt.Sprintf("[%s] %s", auth.Server.DisplayName, desc)
					} else {
						desc = fmt.Sprintf("[%s]", auth.Server.DisplayName)
					}
				}
				schema := t.InputSchema
				if len(schema) == 0 {
					schema = json.RawMessage(`{"type":"object","properties":{}}`)
				}
				filtered = append(filtered, mcpTool{
					Name:        auth.Server.Name + mcpNamespaceSep + t.Name,
					Description: desc,
					InputSchema: schema,
					Annotations: t.Annotations,
				})
			}
			results[idx] = serverTools{tools: filtered}
		}(i, item)
	}
	wg.Wait()

	allTools := make([]mcpTool, 0)
	for _, r := range results {
		allTools = append(allTools, r.tools...)
	}
	writeMCPRPC(w, http.StatusOK, id, map[string]any{"tools": allTools}, nil)
}

func (m *mcpGateway) handleCallTool(w http.ResponseWriter, r *http.Request, id json.RawMessage, rawParams json.RawMessage) {
	start := time.Now()
	logID := newRequestID()
	w.Header().Set("X-Prism-MCP-Log-ID", logID)

	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(rawParams, &params); err != nil || strings.TrimSpace(params.Name) == "" {
		writeMCPRPC(w, http.StatusOK, id, nil, &mcpRPCError{Code: -32602, Message: "tools/call에는 name이 필요합니다"})
		return
	}

	c := callerFrom(r.Context())
	runID := cleanHeaderLabel(r.Header.Get("X-Prism-Run-Id"))
	userID := cleanHeaderLabel(r.Header.Get("X-Prism-User"))
	serverName, toolName, hasPrefix := strings.Cut(params.Name, mcpNamespaceSep)
	if !hasPrefix || serverName == "" || toolName == "" {
		m.record(r.Context(), mcpCallLog{
			ID: logID, RunID: runID, Caller: c, UserID: userID,
			ServerName: "unknown", ToolName: params.Name,
			Status: "invalid_request", ErrorCode: "invalid_tool_name",
			LatencyMS: time.Since(start).Milliseconds(),
		})
		writeMCPToolError(w, id, "도구 이름 형식이 올바르지 않습니다. '서버이름__도구이름' 형식이어야 합니다.")
		return
	}

	entry := mcpCallLog{
		ID:         logID,
		RunID:      runID,
		Caller:     c,
		UserID:     userID,
		ServerName: serverName,
		ToolName:   toolName,
	}
	var scores []<-chan *float64
	finish := func() {
		entry.LatencyMS = time.Since(start).Milliseconds()
		if len(scores) == 0 {
			m.record(r.Context(), entry)
			return
		}
		saved := entry
		m.saving.Go(func() {
			saved.addScores(scores)
			m.record(r.Context(), saved)
		})
	}
	// 가리면 글이 바뀌므로 검사하기 전의 글로 점수를 매긴다
	scoreText := func(rules guards, text string) {
		if done := m.startScore(r.Context(), rules, text); done != nil {
			scores = append(scores, done)
		}
	}

	// 1. 서버 조회 및 팀/키 권한 검사
	listCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	authorized, err := m.listServers(listCtx, c, userID)
	cancel()
	if err != nil {
		entry.Status, entry.ErrorCode = "upstream_error", "mcp_config_unavailable"
		finish()
		writeMCPToolError(w, id, "MCP 권한 설정을 확인할 수 없어 도구 실행을 중단했습니다.")
		return
	}

	var matched *mcpAuthorizedServer
	for i := range authorized {
		if authorized[i].Server.Name == serverName {
			matched = &authorized[i]
			break
		}
	}
	if matched == nil || !canCallMCPTool(matched.Policy, toolName) {
		if matched != nil {
			sid := matched.Server.ID
			entry.ServerID = &sid
		}
		entry.Status, entry.ErrorCode = "blocked_permission", "tool_not_allowed"
		w.Header().Set("X-Prism-MCP-Status", "blocked_permission")
		finish()
		writeMCPToolError(w, id, fmt.Sprintf("Prism 보안 정책에 따라 '%s' 도구의 실행이 차단되었습니다.", params.Name))
		return
	}
	sid := matched.Server.ID
	entry.ServerID = &sid

	if matched.Server.UserTokenMissing {
		entry.Status, entry.ErrorCode = "blocked_permission", "user_credential_missing"
		w.Header().Set("X-Prism-MCP-Status", "blocked_permission")
		finish()
		writeMCPToolError(w, id, fmt.Sprintf("'%s' MCP 서버는 직원 개인 계정 연결이 필요합니다. 사내 앱의 '내 MCP 계정 연결'에서 먼저 로그인해 주세요.", matched.Server.DisplayName))
		return
	}

	if matched.Server.TokenErr != nil {
		entry.Status, entry.ErrorCode = "upstream_error", "mcp_token_unavailable"
		finish()
		writeMCPToolError(w, id, fmt.Sprintf("'%s' MCP 서버의 인증 토큰을 불러올 수 없습니다. 관리자에게 문의하세요.", serverName))
		return
	}

	// 2. 가드레일 규칙 로드 (읽지 못하면 안전을 위해 실행하지 않는다)
	ruleCtx, cancelRule := context.WithTimeout(r.Context(), 3*time.Second)
	who := askerOf(c, userID)
	rules, err := m.loadRules(ruleCtx, who)
	var resultRules guards
	if err == nil {
		// 도구를 부른 뒤에 못 읽으면 이미 실행된 결과를 버리게 되므로 미리 읽는다
		resultRules, err = m.loadResults(ruleCtx, who)
	}
	cancelRule()
	if err != nil {
		entry.Status, entry.ErrorCode = "blocked_guardrail", "privacy_check_unavailable"
		w.Header().Set("X-Prism-MCP-Status", "blocked_guardrail")
		finish()
		writeMCPToolError(w, id, "개인정보 가드레일을 확인할 수 없어 도구 실행을 차단했습니다.")
		return
	}

	// 3. 입력 인자 가드레일 검사 (차단 또는 마스킹)
	argsRaw := params.Arguments
	if len(argsRaw) == 0 {
		argsRaw = json.RawMessage(`{}`)
	}
	inFields := map[string]json.RawMessage{"input": argsRaw}
	scoreText(rules, valuesText(argsRaw))
	inMask, inErr := m.checkFields(r.Context(), inFields, rules)
	mergeCounts(&entry.PersonalInfo, inMask.Counts)
	mergeCounts(&entry.LoggedInfo, inMask.Logged)
	if inErr != nil {
		var blocked errBlocked
		entry.Status, entry.ErrorCode = "blocked_guardrail", "input_personal_info_blocked"
		if !errors.As(inErr, &blocked) {
			entry.ErrorCode = "privacy_check_unavailable" // 걸린 것이 아니라 검사를 못 했다
		}
		w.Header().Set("X-Prism-MCP-Status", "blocked_guardrail")
		finish()
		if errors.As(inErr, &blocked) {
			writeMCPToolError(w, id, "도구 입력값에 "+blocked.Error())
		} else {
			writeMCPToolError(w, id, "도구 입력값의 개인정보 검사에 실패해 실행을 차단했습니다.")
		}
		return
	}
	maskedArgs := inFields["input"]

	// 4. 업스트림 MCP 서버 호출
	callRes, callErr := m.client.callTool(r.Context(), matched.Server, toolName, maskedArgs)
	if callErr != nil {
		if errors.Is(callErr, context.DeadlineExceeded) || errors.Is(r.Context().Err(), context.DeadlineExceeded) {
			entry.Status, entry.ErrorCode = "timeout", "mcp_upstream_timeout"
		} else {
			entry.Status, entry.ErrorCode = "upstream_error", "mcp_upstream_error"
		}
		w.Header().Set("X-Prism-MCP-Status", entry.Status)
		finish()
		writeMCPToolError(w, id, fmt.Sprintf("MCP 서버(%s) 호출에 실패했습니다: %v", serverName, callErr))
		return
	}

	// 5. 출력 결과 가드레일 검사 (외부 LLM으로 고객 민감정보가 유출되지 않도록 마스킹/차단)
	contentBytes, _ := json.Marshal(callRes.Content)
	outFields := map[string]json.RawMessage{"content": contentBytes}
	if len(callRes.StructuredContent) > 0 {
		outFields["input"] = callRes.StructuredContent
	}
	scoreText(resultRules, resultText(callRes))
	outMask, outErr := m.checkFields(r.Context(), outFields, resultRules)
	mergeCounts(&entry.PersonalInfo, outMask.Counts)
	mergeCounts(&entry.LoggedInfo, outMask.Logged)
	if outErr != nil {
		var blocked errBlocked
		entry.Status, entry.ErrorCode = "blocked_guardrail", "output_personal_info_blocked"
		if !errors.As(outErr, &blocked) {
			entry.ErrorCode = "privacy_check_unavailable" // 걸린 것이 아니라 검사를 못 했다
		}
		w.Header().Set("X-Prism-MCP-Status", "blocked_guardrail")
		finish()
		if errors.As(outErr, &blocked) {
			writeMCPToolError(w, id, "도구 실행 결과에 민감정보가 포함되어 차단되었습니다: "+blocked.Error())
		} else {
			writeMCPToolError(w, id, "도구 실행 결과의 개인정보 검사에 실패해 결과를 차단했습니다.")
		}
		return
	}

	var maskedContent []json.RawMessage
	if json.Unmarshal(outFields["content"], &maskedContent) == nil {
		callRes.Content = maskedContent
	}
	if len(callRes.StructuredContent) > 0 {
		callRes.StructuredContent = outFields["input"]
	}

	if encoded := encodeMaskCounts(entry.PersonalInfo); encoded != "" {
		w.Header().Set("X-Prism-MCP-Masked", encoded)
	}
	entry.Status = "ok"
	w.Header().Set("X-Prism-MCP-Status", "ok")
	finish()

	writeMCPRPC(w, http.StatusOK, id, callRes, nil)
}

func (m *mcpGateway) record(ctx context.Context, entry mcpCallLog) {
	if m.saveLog == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := m.saveLog(ctx, entry); err != nil {
		log.Printf("MCP 호출 기록 저장 실패: id=%s server=%s tool=%s: %v", entry.ID, entry.ServerName, entry.ToolName, err)
	}
}

func cleanHeaderLabel(raw string) string {
	v := strings.TrimSpace(raw)
	if v == "" || !validLabel(v) || len(findSensitive(v, "")) > 0 {
		return ""
	}
	return v
}

func mergeCounts(dst *map[string]int, src map[string]int) {
	if len(src) == 0 {
		return
	}
	if *dst == nil {
		*dst = map[string]int{}
	}
	for k, v := range src {
		(*dst)[k] += v
	}
}

func encodeMaskCounts(counts map[string]int) string {
	if len(counts) == 0 {
		return ""
	}
	vals := url.Values{}
	for k, v := range counts {
		vals.Set(k, strconv.Itoa(v))
	}
	return vals.Encode()
}

func writeMCPRPC(w http.ResponseWriter, status int, id json.RawMessage, result any, rpcErr *mcpRPCError) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	resp := map[string]any{"jsonrpc": "2.0"}
	if len(id) > 0 {
		resp["id"] = id
	}
	if rpcErr != nil {
		resp["error"] = rpcErr
	} else {
		resp["result"] = result
	}
	json.NewEncoder(w).Encode(resp)
}

func writeMCPToolError(w http.ResponseWriter, id json.RawMessage, message string) {
	writeMCPRPC(w, http.StatusOK, id, map[string]any{
		"content": []map[string]any{{"type": "text", "text": message}},
		"isError": true,
	}, nil)
}
