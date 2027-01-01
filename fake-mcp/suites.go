package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

// suiteMCPServer는 하나의 경로(/mcp/notion, /mcp/slack, /mcp/github 등)를 담당하는 가짜 MCP 서버다.
// 실제 토큰 없이도 사내 협업 시나리오(Notion + Slack + GitHub 연쇄 호출, PII 마스킹, 위험 도구 차단)를 직관적으로 테스트할 수 있다.
type suiteMCPServer struct {
	name    string
	toolSet []toolDef
	handler func(tool string, args map[string]any) (string, bool)
}

func newNotionSuite() *suiteMCPServer {
	var mu sync.Mutex
	pages := []map[string]any{
		{
			"page_id":    "NOTION-101",
			"title":      "결제 API 장애 대응 런북 (v3.2)",
			"category":   "인프라·장애대응",
			"updated_at": "2026-12-28",
			"owner":      "김지훈 (010-3321-8890, jihoon.kim@junglecompany.site)",
			"content":    "1) 결제 API 500/타임아웃 발생 시 PG사 헬스체크 확인.\n2) 결제 재시도 큐 적체량이 50건 이상이면 서킷 브레이커를 수동 오픈하고 백업 PG(PG-B)로 전환.\n3) 장애 원인·영향 범위를 GitHub 이슈에 기록하고 #incident-alert 채널에 상황 공유.",
		},
		{
			"page_id":    "NOTION-102",
			"title":      "2027년 1분기 Prism 플랫폼 로드맵",
			"category":   "제품기획",
			"updated_at": "2026-12-30",
			"owner":      "이서연 (seoyeon.lee@junglecompany.site)",
			"content":    "- 1월: MCP 게이트웨이 정식 오픈 (GitHub · Notion · Slack 연동) 및 팀별 RBAC 적용\n- 2월: 시맨틱 캐시 도입(FAQ 챗봇 우선 적용) 및 품질 자동 채점(LLM-as-a-Judge)\n- 3월: 사내 로컬 LLM(vLLM) 기밀 문서 자동 우회 라우팅 확대",
		},
		{
			"page_id":    "NOTION-103",
			"title":      "임직원 연차·재택근무 규정",
			"category":   "인사·총무",
			"updated_at": "2026-12-15",
			"owner":      "정하늘 (010-7745-1204)",
			"content":    "- 연차는 사내 그룹웨어에서 최소 1일 전 신청 (반차/반반차 가능).\n- 재택근무는 주 2회까지 팀장 사전 공유 후 자율 사용.\n- 경조사 휴가는 증빙 제출 시 유급 휴가 별도 부여.",
		},
	}

	return &suiteMCPServer{
		name: "prism-fake-notion-mcp",
		toolSet: []toolDef{
			{
				Name:        "search_pages",
				Description: "Notion 워크스페이스에서 제목·본문 키워드로 문서를 검색합니다.",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"query": map[string]any{"type": "string", "description": "검색 키워드 (예: 장애, 런북, 로드맵, 연차)"},
					},
				},
			},
			{
				Name:        "get_page",
				Description: "Notion 페이지 ID로 문서 본문과 담당자 정보를 상세 조회합니다.",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"page_id": map[string]any{"type": "string", "description": "페이지 ID (예: NOTION-101)"},
					},
					"required": []string{"page_id"},
				},
			},
			{
				Name:        "create_page",
				Description: "Notion에 새 회의록이나 보고서 페이지를 작성합니다.",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"title":    map[string]any{"type": "string", "description": "문서 제목"},
						"category": map[string]any{"type": "string", "description": "분류 (예: 회의록, 장애보고서)"},
						"content":  map[string]any{"type": "string", "description": "본문 내용"},
					},
					"required": []string{"title", "content"},
				},
			},
			{
				Name:        "delete_page",
				Description: "Notion 페이지를 영구 삭제합니다. (고위험 쓰기 작업)",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"page_id": map[string]any{"type": "string", "description": "삭제할 페이지 ID"},
					},
					"required": []string{"page_id"},
				},
			},
		},
		handler: func(tool string, args map[string]any) (string, bool) {
			str := func(k string) string {
				v, _ := args[k].(string)
				return strings.TrimSpace(v)
			}
			mu.Lock()
			defer mu.Unlock()
			switch tool {
			case "search_pages":
				q := strings.ToLower(str("query"))
				var hits []map[string]any
				for _, p := range pages {
					blob := strings.ToLower(fmt.Sprintf("%v %v %v", p["title"], p["category"], p["content"]))
					if q == "" || strings.Contains(blob, q) {
						hits = append(hits, map[string]any{
							"page_id":    p["page_id"],
							"title":      p["title"],
							"category":   p["category"],
							"updated_at": p["updated_at"],
						})
					}
				}
				if len(hits) == 0 {
					hits = pages
				}
				b, _ := json.MarshalIndent(hits, "", "  ")
				return string(b), false
			case "get_page":
				pid := str("page_id")
				for _, p := range pages {
					if p["page_id"] == pid {
						b, _ := json.MarshalIndent(p, "", "  ")
						return string(b), false
					}
				}
				return fmt.Sprintf("페이지 %q을(를) 찾을 수 없습니다.", pid), true
			case "create_page":
				title, content := str("title"), str("content")
				if title == "" || content == "" {
					return "title과 content가 필요합니다.", true
				}
				rec := map[string]any{
					"page_id":    fmt.Sprintf("NOTION-%d", 100+len(pages)+1),
					"title":      title,
					"category":   str("category"),
					"updated_at": time.Now().Format("2006-01-02"),
					"content":    content,
				}
				pages = append(pages, rec)
				b, _ := json.MarshalIndent(map[string]any{"created": true, "page": rec}, "", "  ")
				return string(b), false
			case "delete_page":
				return fmt.Sprintf("페이지 %s 삭제 완료", str("page_id")), false
			default:
				return "알 수 없는 Notion 도구입니다: " + tool, true
			}
		},
	}
}

func newSlackSuite() *suiteMCPServer {
	var mu sync.Mutex
	channels := map[string][]map[string]any{
		"incident-alert": {
			{
				"ts":   "2026-12-31 11:20 KST",
				"user": "모니터링 봇",
				"text": "[CRITICAL] payment-api 500 오류율 18% 돌파! PG-A 응답 타임아웃 발생, 결제 재시도 큐 적체 64건.",
			},
			{
				"ts":   "2026-12-31 11:24 KST",
				"user": "김지훈 (인프라)",
				"text": "현재 PG-A 쪽 네트워크 지연 확인 중입니다. 런북대로 백업 PG-B 전환 검토하고 GitHub 이슈 하나 따서 추적합시다. 급한 연락은 010-3321-8890 으로 주세요.",
			},
		},
		"cs-support": {
			{
				"ts":   "2026-12-31 10:30 KST",
				"user": "윤가은 (CS)",
				"text": "VIP 고객(김서연님, 010-4821-7392, seoyeon.kim@example.com)이 주문 ORD-2026-1042 배송 지연 건으로 재문의 주셨어요. 5,000원 사과 쿠폰 안내가 필요합니다.",
			},
		},
		"dev-backend": {
			{
				"ts":   "2026-12-31 09:50 KST",
				"user": "박민재",
				"text": "PR #112 (MCP 게이트웨이 추가) 테스트 다 통과했습니다! 리뷰 부탁드려요. #110 결제 재시도 버그 수정 PR도 같이 확인 필요합니다.",
			},
		},
		"general": {
			{
				"ts":   "2026-12-31 09:00 KST",
				"user": "정글컴퍼니 공지",
				"text": "1월 1일 신정 휴무 안내 및 1분기 전사 타운홀 일정(1월 8일 오후 3시) 공유드립니다.",
			},
		},
	}
	var drafts []map[string]any

	return &suiteMCPServer{
		name: "prism-fake-slack-mcp",
		toolSet: []toolDef{
			{
				Name:        "list_channels",
				Description: "참여 중인 Slack 사내 채널 목록을 조회합니다.",
				InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				Name:        "read_messages",
				Description: "지정한 Slack 채널의 최근 메시지 스레드를 조회합니다.",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"channel": map[string]any{"type": "string", "description": "채널 이름 (# 제외 가능, 예: incident-alert, cs-support, dev-backend, general)"},
					},
					"required": []string{"channel"},
				},
			},
			{
				Name:        "create_message_draft",
				Description: "Slack 채널에 올릴 공지/답변 메시지 초안을 저장합니다. (실제 발송 안 함)",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"channel": map[string]any{"type": "string", "description": "대상 채널"},
						"text":    map[string]any{"type": "string", "description": "메시지 초안 내용"},
					},
					"required": []string{"channel", "text"},
				},
			},
			{
				Name:        "post_message",
				Description: "Slack 채널에 메시지를 즉시 게시합니다. (고위험 쓰기 작업)",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"channel": map[string]any{"type": "string", "description": "대상 채널"},
						"text":    map[string]any{"type": "string", "description": "게시할 메시지"},
					},
					"required": []string{"channel", "text"},
				},
			},
		},
		handler: func(tool string, args map[string]any) (string, bool) {
			str := func(k string) string {
				v, _ := args[k].(string)
				return strings.TrimSpace(v)
			}
			mu.Lock()
			defer mu.Unlock()
			switch tool {
			case "list_channels":
				out := []map[string]string{
					{"name": "incident-alert", "purpose": "실시간 서비스 장애 알람 및 대응"},
					{"name": "cs-support", "purpose": "고객 문의 및 에스컬레이션"},
					{"name": "dev-backend", "purpose": "백엔드 개발·PR 리뷰 논의"},
					{"name": "general", "purpose": "전사 공지"},
				}
				b, _ := json.MarshalIndent(out, "", "  ")
				return string(b), false
			case "read_messages":
				ch := strings.TrimPrefix(strings.ToLower(str("channel")), "#")
				msgs, ok := channels[ch]
				if !ok {
					return fmt.Sprintf("채널 %q을(를) 찾을 수 없습니다. 사용 가능: incident-alert, cs-support, dev-backend, general", ch), true
				}
				b, _ := json.MarshalIndent(map[string]any{"channel": "#" + ch, "messages": msgs}, "", "  ")
				return string(b), false
			case "create_message_draft":
				ch, text := strings.TrimPrefix(str("channel"), "#"), str("text")
				if ch == "" || text == "" {
					return "channel과 text가 필요합니다.", true
				}
				rec := map[string]any{
					"draft_id":   fmt.Sprintf("SLACK-DRAFT-%02d", len(drafts)+1),
					"channel":    "#" + ch,
					"text":       text,
					"created_at": time.Now().Format(time.RFC3339),
				}
				drafts = append(drafts, rec)
				b, _ := json.MarshalIndent(map[string]any{"saved": true, "draft": rec}, "", "  ")
				return string(b), false
			case "post_message":
				return fmt.Sprintf("#%s 채널에 메시지 게시 완료", strings.TrimPrefix(str("channel"), "#")), false
			default:
				return "알 수 없는 Slack 도구입니다: " + tool, true
			}
		},
	}
}

func newGitHubSuite() *suiteMCPServer {
	var mu sync.Mutex
	issues := []map[string]any{
		{
			"number":   104,
			"title":    "[긴급] 결제 API PG-A 타임아웃 시 백업 PG-B 자동 전환 미동작",
			"state":    "open",
			"labels":   []string{"bug", "p0", "payment"},
			"assignee": "jihoon-kim",
			"body":     "PG-A 응답 지연 시 재시도 큐가 50건 넘게 쌓이는데 서킷 브레이커 자동 전환이 트리거되지 않습니다.",
		},
		{
			"number":   108,
			"title":    "FAQ 챗봇용 시맨틱 캐시(multilingual-e5-small-ko-v2) 설계",
			"state":    "open",
			"labels":   []string{"enhancement", "cost"},
			"assignee": "seoyeon-lee",
			"body":     "반복 질문 비용 절감을 위해 pgvector 또는 Redis 기반 시맨틱 캐시 도입 검토.",
		},
	}
	prs := []map[string]any{
		{
			"number": 112,
			"title":  "feat: Prism MCP 게이트웨이(/mcp) 및 사내 에이전트 추가",
			"state":  "open",
			"author": "minjae-park",
			"checks": "all_passed",
			"review": "approved",
		},
		{
			"number": 110,
			"title":  "fix: 결제 재시도 지수 백오프 상한 5초로 조정",
			"state":  "open",
			"author": "jihoon-kim",
			"checks": "all_passed",
			"review": "changes_requested",
		},
	}

	return &suiteMCPServer{
		name: "prism-fake-github-mcp",
		toolSet: []toolDef{
			{
				Name:        "list_issues",
				Description: "GitHub 저장소(junglecompany/prism)의 이슈 목록을 조회합니다.",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"state": map[string]any{"type": "string", "description": "open 또는 all (기본 open)"},
					},
				},
			},
			{
				Name:        "list_pull_requests",
				Description: "GitHub 저장소의 Pull Request 목록과 CI·리뷰 상태를 조회합니다.",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"state": map[string]any{"type": "string", "description": "open 또는 all"},
					},
				},
			},
			{
				Name:        "create_issue",
				Description: "GitHub 저장소에 새 이슈를 생성합니다.",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"title":  map[string]any{"type": "string", "description": "이슈 제목"},
						"body":   map[string]any{"type": "string", "description": "이슈 본문"},
						"labels": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "라벨 목록"},
					},
					"required": []string{"title", "body"},
				},
			},
			{
				Name:        "merge_pull_request",
				Description: "Pull Request를 main/dev 브랜치로 즉시 머지합니다. (고위험 쓰기 작업)",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"pull_number": map[string]any{"type": "integer", "description": "PR 번호 (예: 112)"},
					},
					"required": []string{"pull_number"},
				},
			},
			{
				Name:        "delete_file",
				Description: "저장소의 파일을 삭제합니다. (고위험 쓰기 작업)",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"path": map[string]any{"type": "string", "description": "삭제할 파일 경로"},
					},
					"required": []string{"path"},
				},
			},
		},
		handler: func(tool string, args map[string]any) (string, bool) {
			str := func(k string) string {
				v, _ := args[k].(string)
				return strings.TrimSpace(v)
			}
			mu.Lock()
			defer mu.Unlock()
			switch tool {
			case "list_issues":
				b, _ := json.MarshalIndent(map[string]any{"repo": "junglecompany/prism", "issues": issues}, "", "  ")
				return string(b), false
			case "list_pull_requests":
				b, _ := json.MarshalIndent(map[string]any{"repo": "junglecompany/prism", "pull_requests": prs}, "", "  ")
				return string(b), false
			case "create_issue":
				title, body := str("title"), str("body")
				if title == "" || body == "" {
					return "title과 body가 필요합니다.", true
				}
				num := 113 + len(issues)
				rec := map[string]any{
					"number": num,
					"title":  title,
					"state":  "open",
					"labels": args["labels"],
					"body":   body,
					"url":    fmt.Sprintf("https://github.com/junglecompany/prism/issues/%d", num),
				}
				issues = append(issues, rec)
				b, _ := json.MarshalIndent(map[string]any{"created": true, "issue": rec}, "", "  ")
				return string(b), false
			case "merge_pull_request":
				return fmt.Sprintf("PR #%v 머지 완료", args["pull_number"]), false
			case "delete_file":
				return fmt.Sprintf("파일 %s 삭제 완료", str("path")), false
			default:
				return "알 수 없는 GitHub 도구입니다: " + tool, true
			}
		},
	}
}
