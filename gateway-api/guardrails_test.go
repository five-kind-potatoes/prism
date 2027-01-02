package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func makeGuards(t *testing.T, items ...guardrailItem) guards {
	t.Helper()
	var g guards
	for _, item := range items {
		r, err := item.rule()
		if err != nil {
			t.Fatal(err)
		}
		if r != nil {
			g = append(g, *r)
		}
	}
	return g
}

func maskWith(t *testing.T, g guards, body string) (string, *mask, error) {
	t.Helper()
	req, err := parseChat([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	m, err := maskRequest(&req, g)
	return string(req.fields["messages"]), m, err
}

func TestGuardrailItems(t *testing.T) {
	word := guardrailItem{Name: "금지어", Method: "word", Values: []string{"한빛", "한빛상사", "Falcon"}, Skips: []string{"한빛상사 홈페이지"}, Action: actMask}
	shape := guardrailItem{Name: "고객번호", Method: "shape", Values: []string{"CU-123456"}, Skips: []string{"CU-000000"}, Action: actMask}
	regex := guardrailItem{Name: "계약번호", Method: "regex", Values: []string{"CT[0-9]{4}-[0-9]{4}"}, Action: actMask}
	phone := guardrailItem{Name: "전화번호", BuiltIn: "phone", Method: "shape", Examples: []string{"1588-1234"}, Skips: []string{"010-0000-0000"}, Action: actMask}
	license := guardrailItem{Name: "운전면허번호", BuiltIn: "license", Method: "shape", Action: actMask}
	account := guardrailItem{Name: "계좌번호", BuiltIn: "account", Method: "shape", Action: actMask}
	passport := guardrailItem{Name: "여권번호", BuiltIn: "passport", Method: "shape", Action: actMask}
	tests := []struct {
		name     string
		item     []guardrailItem
		in, want string
	}{
		{"긴 단어부터", []guardrailItem{word}, "한빛상사와 FALCON", "[금지어_1]와 [금지어_2]"},
		{"제외할 값", []guardrailItem{word}, "한빛상사 홈페이지와 한빛상사", "한빛상사 홈페이지와 [금지어_1]"},
		{"번호 모양", []guardrailItem{shape}, "고객 AB-204817, CU-000000, CU-2048171, X-CU-204817", "고객 [고객번호_1], CU-000000, CU-2048171, X-CU-204817"},
		{"정규식", []guardrailItem{regex}, "CT2026-0001 확인", "[계약번호_1] 확인"},
		{"더한 번호 예시", []guardrailItem{phone}, "1577-9999, 010-1234-5678, 010-0000-0000", "[전화번호_1], [전화번호_2], 010-0000-0000"},
		{"넣지 않은 항목은 찾지 않음", []guardrailItem{phone}, "900101-1234567", "900101-1234567"},
		{"면허번호는 계좌번호보다 먼저", []guardrailItem{account, license}, "11-12-123456-01, 110-123-456789", "[운전면허번호_1], [계좌번호_1]"},
		{"여권번호", []guardrailItem{passport}, "M123A4567 XM123A4567", "[여권번호_1] XM123A4567"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, _, err := maskWith(t, makeGuards(t, tt.item...), userSays(tt.in))
			want, _ := json.Marshal(tt.want)
			if err != nil || got != `[{"role":"user","content":`+string(want)+`}]` {
				t.Errorf("오류 = %v\n결과   = %s\n기대값 = %s", err, got, want)
			}
		})
	}
}

func TestGuardrailActions(t *testing.T) {
	item := func(name, action string, values ...string) guardrailItem {
		return guardrailItem{Name: name, Method: "word", Values: values, Action: action}
	}
	g := makeGuards(t, item("기록", actLog, "새봄물산", "미래"), item("가림", actMask, "미래전자"), item("막음", actBlock, "인수합병"),
		guardrailItem{Name: "주민등록번호", BuiltIn: "rrn", Method: "shape", Action: actMask},
		guardrailItem{Name: "카드번호", BuiltIn: "card", Method: "shape", Action: actLog})

	got, m, err := maskWith(t, g, userSays("새봄물산 새봄물산 미래전자 900101[-]1234568 4111-1111-1111-1111"))
	if err != nil || !strings.Contains(got, "새봄물산 새봄물산 [가림_1] [주민등록번호_1] 4111-1111-1111-1111") {
		t.Errorf("오류 = %v, 결과 = %s", err, got)
	}
	if m.Logged["기록"] != 1 || m.Logged[kindCard] != 1 || len(m.Counts) != 2 || m.Counts[kindResident] != 1 {
		t.Errorf("개수 = %v, 기록 = %v", m.Counts, m.Logged)
	}
	if out, _ := m.restore("[주민등록번호_1], [가림_1]", true); out != "900101[-]1234568, 미래전자" {
		t.Errorf("되돌린 글 = %s", out)
	}

	_, m, err = maskWith(t, g, userSays("인수합병 새봄물산"))
	var blocked errBlocked
	if !errors.As(err, &blocked) || !strings.HasPrefix(err.Error(), "막음 1건이 있어 ") || !strings.HasSuffix(err.Error(), "삭제 후 다시 질문해 주세요") || !strings.Contains(blocked.forTools(), "지난 대화") || strings.Contains(err.Error(), "인수합병") {
		t.Errorf("오류 = %v", err)
	}
	if m.Counts["막음"] != 1 || m.Logged["기록"] != 1 {
		t.Errorf("개수 = %v, 기록 = %v", m.Counts, m.Logged)
	}
}

// 관리자가 정한 단어가 요청의 형식까지 바꾸면 LLM이 요청을 읽지 못한다.
func TestGuardrailsLeaveFormatAlone(t *testing.T) {
	g := makeGuards(t, guardrailItem{Name: "단어", Method: "word", Values: []string{"user", "content", "text", "send", "기밀"}, Action: actMask})
	in := `[{"role":"user","name":"send","content"                    :[{"type":"text","text":"user 기밀"}]},` +
		`{"role":"assistant","content":null,"tool_calls":[{"type":"function","function":{"name":"send","arguments":"{\"기밀\":\"text\",\"n\":[\"기밀\"]}"}}]},` +
		`{"role":"assistant","content":[{"type":"tool_use","name":"send","input":{"to":{"role":"기밀"}}}]}]`
	want := `[{"role":"user","name":"send","content"                    :[{"type":"text","text":"[단어_1] [단어_2]"}]},` +
		`{"role":"assistant","content":null,"tool_calls":[{"type":"function","function":{"name":"send","arguments":"{\"[단어_2]\":\"[단어_3]\",\"n\":[\"[단어_2]\"]}"}}]},` +
		`{"role":"assistant","content":[{"type":"tool_use","name":"send","input":{"to":{"role":"[단어_2]"}}}]}]`
	got, _, err := maskWith(t, g, `{"model":"a","messages":`+in+`}`)
	if err != nil || got != want {
		t.Errorf("오류 = %v\n결과   = %s\n기대값 = %s", err, got, want)
	}
}

func TestRestoreCustomLabels(t *testing.T) {
	g := makeGuards(t, guardrailItem{Name: `VIP [고객] 관리 번호 스무 글자까지임`, Method: "word", Values: []string{"홍길동"}, Action: actMask})
	got, m, err := maskWith(t, g, userSays("홍길동"))
	label := "[VIP 고객 관리 번호 스무 글자까지임_1]"
	if err != nil || !strings.Contains(got, label) {
		t.Fatalf("오류 = %v, 결과 = %s", err, got)
	}
	for size := 1; size < 9; size++ {
		out, held := "", ""
		for runes := []rune(label + "님"); len(runes) > 0; {
			n := min(size, len(runes))
			var part string
			part, held = m.restore(held+string(runes[:n]), false)
			out, runes = out+part, runes[n:]
		}
		if out+held != "홍길동님" {
			t.Errorf("%d글자씩: %q", size, out+held)
		}
	}
}

func TestBrokenGuardrailItems(t *testing.T) {
	for _, item := range []guardrailItem{
		{Name: "a", Method: "regex", Values: []string{"("}, Action: actMask},
		{Name: "a", Method: "모름", Action: actMask},
		{Name: "a", BuiltIn: "모름", Action: actMask},
		{Name: "a", Method: "word", Values: []string{"가나"}, Action: "모름"},
	} {
		if _, err := item.rule(); err == nil {
			t.Errorf("틀린 항목을 받았다: %+v", item)
		}
	}
	if r, err := (guardrailItem{Name: "a", Method: "ai", Values: []string{"기준"}, Action: actBlock}).rule(); r != nil || err != nil {
		t.Errorf("AI 판단 = %v, %v", r, err)
	}
	check := checkWith(func(context.Context, asker) ([]rule, error) { return nil, errors.New("DB 고장") }, nil, nil, nil)
	if _, err := check(context.Background(), &chatRequest{}); err == nil {
		t.Error("가드레일을 읽지 못했는데 통과시켰다")
	}
}

func TestGuardrailsAreFast(t *testing.T) {
	g := makeGuards(t, guardrailItem{Name: "번호", Method: "shape", Values: []string{"A-1234", "가-12345"}, Action: actMask},
		guardrailItem{Name: "단어", Method: "word", Values: []string{"한빛상사", "인수합병"}, Skips: []string{"한빛상사 홈페이지"}, Action: actMask})
	for _, piece := range []string{"AA-12345 ", "한빛상사 ", "한빛상사 홈페이지"} {
		text := strings.Repeat(piece, 1<<20/len(piece))
		start := time.Now()
		g.find(text, "", true)
		if took := time.Since(start); took > 5*time.Second {
			t.Errorf("%q 1MB를 검사하는 데 %v 걸렸다", piece, took)
		}
	}
}

func TestLoadRulesInDB(t *testing.T) {
	budget, _ := testDB(t)
	db, ctx := budget.db, context.Background()
	name := "test-" + newRequestID()
	var id int64
	if err := db.QueryRow(ctx, `INSERT INTO guardrails (name) VALUES ($1) RETURNING id`, name).Scan(&id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Exec(ctx, `DELETE FROM guardrails WHERE id = $1`, id) })
	load := loadRulesInDB(db, forQuestion)
	mine := func() *rule {
		t.Helper()
		rules, err := load(ctx, asker{})
		if err != nil {
			t.Fatal(err)
		}
		for i := range rules {
			if rules[i].Kind == name {
				return &rules[i]
			}
		}
		return nil
	}
	if r := mine(); r != nil {
		t.Fatalf("없는 항목이 있다: %+v", r)
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	var item, other int64
	if err := db.QueryRow(ctx, `INSERT INTO guardrail_items (name, method, find_values, skip_values)
		VALUES ($1, 'word', '{시험단어}', '{시험단어장}') RETURNING id`, name).Scan(&item); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec(ctx, `DELETE FROM guardrails WHERE name LIKE $1 || '%'`, name)
		db.Exec(ctx, `DELETE FROM guardrail_items WHERE id = $1`, item)
	})
	if r := mine(); r != nil {
		t.Errorf("가드레일에 담지 않은 항목을 검사한다: %+v", r)
	}
	exec(`INSERT INTO guardrail_members VALUES ($1, $2, 1, 'mask')`, id, item)
	exec(`UPDATE guardrails SET version = version + 1 WHERE id = $1`, id)
	if r := mine(); r == nil || r.Action != actMask || r.skips == nil {
		t.Errorf("저장한 항목 = %+v", r)
	}
	// 다른 가드레일이 같은 항목을 막기로 담으면 막는다
	if err := db.QueryRow(ctx, `INSERT INTO guardrails (name) VALUES ($1 || '-2') RETURNING id`, name).Scan(&other); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO guardrail_members VALUES ($1, $2, 1, 'block')`, other, item)
	exec(`UPDATE guardrails SET version = version + 1 WHERE id = $1`, other)
	if r := mine(); r == nil || r.Action != actBlock {
		t.Errorf("가장 강한 처리가 아니다: %+v", r)
	}
	// 항목만 고쳐도 바로 적용된다
	exec(`UPDATE guardrail_items SET skip_values = '{}', version = version + 1 WHERE id = $1`, item)
	if r := mine(); r == nil || r.skips != nil {
		t.Errorf("고친 항목 = %+v", r)
	}
	exec(`DELETE FROM guardrails WHERE id = $1`, other)
	db.Exec(ctx, `DELETE FROM guardrails WHERE id = $1`, id)
	if r := mine(); r != nil {
		t.Errorf("지운 항목이 남았다: %+v", r)
	}
}

func TestBlockedGuide(t *testing.T) {
	word := func(name string) guardrailItem {
		return guardrailItem{Name: name, Method: "word", Values: []string{name}, Action: actBlock}
	}
	_, _, err := maskWith(t, makeGuards(t, word("주민등록번호"), word("카드번호"), word("금지어")), userSays("주민등록번호 카드번호 카드번호 금지어"))
	if want := "금지어 1건, 주민등록번호 1건, 카드번호 1건이 있어 보내지 않았습니다. 삭제 후 다시 질문해 주세요"; err == nil || err.Error() != want {
		t.Errorf("오류 = %v, 원하는 것 = %s", err, want)
	}
}

// 콘솔을 거치지 않고 저장된 값이라도, 항목 하나 때문에 모든 질문이 멈추면 안 된다
func TestSkipsShapeThatIsTooLong(t *testing.T) {
	long := strings.Repeat("1", 1001) // Go 정규식의 반복은 1000번까지다
	for _, item := range []guardrailItem{
		{Name: "긴 번호", Method: "shape", Action: actBlock, Values: []string{long}},
		{Name: "카드번호", BuiltIn: "card", Action: actBlock, Examples: []string{long}},
	} {
		if made, err := item.rule(); err == nil {
			t.Errorf("%s: 오류가 나야 한다: %+v", item.Name, made)
		}
	}
}
