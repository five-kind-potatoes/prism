package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// 여기의 이름과 번호는 모두 지어낸 값이다

func fieldsOf(t *testing.T, body string) map[string]json.RawMessage {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &fields); err != nil {
		t.Fatal(err)
	}
	return fields
}

func TestReadQuestion(t *testing.T) {
	phoneLog := guards{{Kind: kindPhone, Action: actLog, BuiltIn: true}}
	for _, tt := range []struct {
		name, body, text, result string
		guards                   guards
		found                    []foundValue
	}{
		{"지난 대화에서 막힌 것은 세지 않는다", `{"messages":[{"role":"user","content":"900101-1234567"},{"role":"user","content":"안녕"}]}`, "안녕", "pass", defaultGuards, nil},
		{"가린다", `{"messages":[{"role":"user","content":[{"type":"text","text":"010-1234-5678로 전화"}]}]}`, "010-1234-5678로 전화", "mask", defaultGuards, []foundValue{{kindPhone, "010-1234-5678"}}},
		{"기록만 하는 번호도 찾는다", `{"input":"010-1234-5678로 전화"}`, "010-1234-5678로 전화", "log", phoneLog, []foundValue{{kindPhone, "010-1234-5678"}}},
		{"끈 검사의 번호도 찾는다", `{"input":[{"role":"user","content":"a@b.com"}]}`, "a@b.com", "pass", phoneLog, []foundValue{{kindEmail, "a@b.com"}}},
		{"앞의 말로 계좌번호를 알아본다", `{"messages":[{"role":"assistant","content":"국민은행 계좌번호는?"},{"role":"user","content":"123456-04-123456"}]}`, "123456-04-123456", "mask", defaultGuards, []foundValue{{kindAccount, "123456-04-123456"}}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			q, result, err := readQuestion(recentMessages(fieldsOf(t, tt.body)), tt.guards)
			if err != nil || q.Text != tt.text || result != tt.result || len(q.Found) != len(tt.found) {
				t.Fatalf("q=%+v result=%s err=%v", q, result, err)
			}
			for i := range tt.found {
				if q.Found[i] != tt.found[i] {
					t.Errorf("찾은 것 = %+v", q.Found)
				}
			}
		})
	}
	if got := recentMessages(fieldsOf(t, `{"messages":[{"role":"user","content":"질문"},{"role":"assistant","content":"답"}]}`)); got != nil {
		t.Errorf("AI의 답은 질문이 아니다: %s", got)
	}
}

func TestMakeSample(t *testing.T) {
	yes := true
	q := trainingQuestion{
		Text: "홍길동(길동님)이 서울 출장 중, 주민번호 900101-1234567, 카드 4111-1111-1111-1111, 박영희 참석, 공일공-일이삼사",
		Found: []foundValue{
			{kindName, "홍길동"}, {kindAddress, "서울"}, {kindResident, "900101-1234567"}, {kindCard, "4111-1111-1111-1111"}, {kindPhone, "공일공-일이삼사"},
		},
	}
	// 사내 AI가 번호까지 아니라고 해도 번호는 바꾼다
	review := trainingReview{Confidential: &yes, Personal: []foundValue{{kindName, "박영희"}, {kindName, "길동"}, {"모르는 종류", "출장"}, {kindName, "글에 없음"}}, Wrong: []string{"서울", "900101-1234567"}}
	s := makeSample(q, review)
	for _, old := range []string{"길동", "박영희", "900101-1234567", "4111-1111-1111-1111", "공일공-일이삼사"} {
		if strings.Contains(s.Text, old) {
			t.Errorf("%q가 남음: %s", old, s.Text)
		}
	}
	if !strings.Contains(s.Text, "서울 출장") || len(s.Spans) != 6 || len(s.Wrong) != 1 {
		t.Fatalf("%+v", s)
	}
	runes := []rune(s.Text)
	if w := s.Wrong[0]; string(runes[w.Start:w.End]) != "서울" {
		t.Errorf("자리가 다름: %+v", w)
	}
	for _, span := range s.Spans {
		if text := string(runes[span.Start:span.End]); span.Kind == kindCard && !luhn(onlyDigits(text)) {
			t.Errorf("카드 모양이 아님: %s", text)
		}
	}
	// 아니라고 한 값 안에 다른 이름이 있으면 둘 수 없다
	s = makeSample(trainingQuestion{Text: "홍길동 거리", Found: []foundValue{{kindAddress, "홍길동 거리"}}},
		trainingReview{Personal: []foundValue{{kindName, "홍길동"}}, Wrong: []string{"홍길동 거리"}})
	if strings.Contains(s.Text, "홍길동") || len(s.Wrong) != 0 {
		t.Errorf("%+v", s)
	}
}

func TestReadReview(t *testing.T) {
	if r, err := readReview("```json\n{\"confidential\":true,\"personal\":[],\"wrong\":[]}\n```"); err != nil || !*r.Confidential {
		t.Errorf("r=%+v err=%v", r, err)
	}
	for _, bad := range []string{"", "모르겠음", "}{", `{"personal":[]}`, `{"confidential":"예"}`} {
		if _, err := readReview(bad); !errors.Is(err, errUnreadable) {
			t.Errorf("%q: err=%v", bad, err)
		}
	}
}

// 세 주소의 질문을 진짜 DB에 저장하고, 가짜 사내 AI로 확인해 원문이 지워지는지 본다.
func TestTrainingLogInDB(t *testing.T) {
	b, _ := testDB(t)
	db, ctx := b.db, t.Context()
	clean := func() {
		for _, sql := range []string{
			`DELETE FROM security_training_raws`, `DELETE FROM security_training_logs`,
			`UPDATE security_training_settings SET is_on = false, keep_days = 7`,
		} {
			if _, err := db.Exec(context.Background(), sql); err != nil {
				t.Fatal(err)
			}
		}
	}
	clean()
	defer clean()

	box, _ := newBox(base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32))))
	answer, status, asked := `{"confidential":true,"personal":[{"kind":"이름","text":"홍길동"}],"wrong":[]}`, 200, ""
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		asked = string(body)
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(object{"choices": []object{{"message": object{"content": answer}}}})
	}))
	defer llm.Close()
	g := &gateway{
		providers: map[string]provider{"local": {BaseURL: llm.URL, Local: true, Adapter: vllmAdapter}},
		client:    llm.Client(),
		findModel: func(context.Context, string) (model, error) { return model{Provider: "local", Name: "gemma"}, nil },
	}
	log := newTrainingLog(db, box, g)
	score := 0.9
	check := checkWith(func(context.Context) ([]rule, error) { return defaultGuards, nil }, nil, nil, func(context.Context, string) (float64, error) { return score, nil })
	send := func(body, source string) string {
		t.Helper()
		id := newRequestID()
		m, err := check(ctx, &chatRequest{fields: fieldsOf(t, body)})
		var blocked errBlocked
		if err != nil && !errors.As(err, &blocked) {
			t.Fatal(err)
		}
		log.note(m, id, source)
		return id
	}
	count := func(table string) (n int) {
		t.Helper()
		if err := db.QueryRow(ctx, `SELECT count(*) FROM `+table).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return
	}
	refresh := func(sql string) {
		t.Helper()
		if _, err := db.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
		if err := log.refresh(ctx); err != nil {
			t.Fatal(err)
		}
	}
	saveOne := func() { t.Helper(); log.save(<-log.waiting) }

	// 처음에는 꺼져 있다
	refresh(`SELECT 1`)
	send(`{"messages":[{"role":"user","content":"안녕"}]}`, "chat")
	if len(log.waiting) != 0 {
		t.Fatal("꺼져 있는데 남김")
	}

	refresh(`UPDATE security_training_settings SET is_on = true`)
	id := send(`{"messages":[{"role":"user","content":"홍길동 주민번호 900101-1234567"}]}`, "messages")
	saveOne()
	var sealed []byte
	var result string
	if err := db.QueryRow(ctx, `SELECT sealed_question, result FROM security_training_raws WHERE id = $1`, id).Scan(&sealed, &result); err != nil {
		t.Fatal(err)
	}
	if result != "block" || strings.Contains(string(sealed), "900101") {
		t.Errorf("result=%s, 원문이 그대로 있음=%v", result, strings.Contains(string(sealed), "900101"))
	}

	if done, err := log.checkOne(ctx); err != nil || !done {
		t.Fatal(done, err)
	}
	if !strings.Contains(asked, "홍길동") || count("security_training_raws") != 0 {
		t.Error("사내 AI가 확인하면 원문을 지워야 한다")
	}
	var isConfidential bool
	if err := db.QueryRow(ctx, `SELECT is_confidential, sealed_sample FROM security_training_logs WHERE id = $1`, id).Scan(&isConfidential, &sealed); err != nil {
		t.Fatal(err)
	}
	text, err := openKey(box, "training:"+id, sealed)
	if err != nil || !isConfidential || strings.Contains(text, "홍길동") || strings.Contains(text, "900101-1234567") {
		t.Errorf("%v %v %s", err, isConfidential, text)
	}
	if done, _ := log.checkOne(ctx); done {
		t.Error("확인할 것이 없어야 한다")
	}

	// 사내 AI가 꺼져 있으면 원문을 두었다가 다시 확인하고, 답을 읽지 못하면 세 번까지만 본다
	send(`{"input":"회의 일정"}`, "responses")
	saveOne()
	status = 503
	if done, err := log.checkOne(ctx); err == nil || done {
		t.Error("꺼져 있으면 오류여야 한다")
	}
	status, answer = 200, "모르겠음"
	for range maxTrainingTries {
		if _, err := db.Exec(ctx, `UPDATE security_training_raws SET claimed_at = NULL`); err != nil {
			t.Fatal(err)
		}
		if done, err := log.checkOne(ctx); err != nil || !done {
			t.Fatal(done, err)
		}
	}
	refresh(`SELECT 1`)
	if count("security_training_raws") != 0 || count("security_training_logs") != 1 {
		t.Error("확인하지 못한 원문은 남기지 않고 지워야 한다")
	}

	// 기간이 지난 원문은 꺼져 있어도 지운다
	send(`{"input":"회의 일정"}`, "responses")
	saveOne()
	refresh(`UPDATE security_training_raws SET created_at = now() - interval '8 days'`)
	if count("security_training_raws") != 0 {
		t.Error("기간이 지난 원문이 남음")
	}

	// 줄이 가득 차도 질문을 기다리게 하지 않는다
	start := time.Now()
	for range trainingQueue + 5 {
		send(`{"input":"회의 일정"}`, "chat")
	}
	if time.Since(start) > 5*time.Second || len(log.waiting) != trainingQueue {
		t.Error("기다리면 안 된다")
	}

	// 사내 AI가 없으면 원문을 모으지 않는다
	g.providers = map[string]provider{"local": {BaseURL: llm.URL}}
	refresh(`SELECT 1`)
	if log.isOn.Load() {
		t.Error("사내 AI가 없는데 켜짐")
	}
}
