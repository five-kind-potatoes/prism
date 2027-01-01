package main

import (
	"bytes"
	"context"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// 학습용 보안 로그는 세 단계로 만든다.
//  1. 질문 원문과 보안 모델의 판단을 암호화해 잠깐 저장한다
//  2. 사내 AI가 판단이 맞는지 확인한다
//  3. 개인정보를 가짜 값으로 바꾼 문장만 남기고 원문은 지운다
//
// 모두 답변과 따로 움직인다. 늦거나 실패해도 직원의 질문은 그대로 나간다.

const (
	maxTrainingText  = 8000      // 이보다 긴 질문(글자 수)은 사내 AI가 확인하기 어려워 남기지 않는다
	maxTrainingBytes = 256 << 10 // 저장을 기다리는 질문이 메모리를 많이 쓰지 않게 한다
	trainingQueue    = 200
	trainingEvery    = 10 * time.Second
	trainingAnswer   = time.Minute // 사내 AI의 답을 기다리는 시간
	maxTrainingTries = 3           // 사내 AI의 답을 이만큼 읽지 못하면 원문을 지운다
)

// checkedQuestion은 검사하기 전의 요청과 그때 쓴 가드레일이다. 메모리에만 잠깐 둔다.
type checkedQuestion struct {
	fields map[string]json.RawMessage
	guards guards
}

// foundValue는 질문에서 찾은 정보 하나다.
type foundValue struct {
	Kind string `json:"kind"`
	Text string `json:"text"`
}

// trainingQuestion은 암호화해서 저장하는 원문이다.
type trainingQuestion struct {
	Text          string       `json:"text"`
	Found         []foundValue `json:"found"`          // 보안 모델과 규칙이 찾은 정보
	PeopleChecked bool         `json:"people_checked"` // 이름과 주소까지 검사했는지
}

// trainingRaw는 security_training_raws 테이블의 한 줄이다.
type trainingRaw struct {
	ID       string
	Created  time.Time
	Source   string
	Result   string
	Score    *float64
	Question trainingQuestion
}

// trainingLog는 학습용 보안 로그를 모은다.
type trainingLog struct {
	db      *pgxpool.Pool
	box     cipher.AEAD
	find    func(ctx context.Context) (model, *failure) // 사내 AI를 찾는다
	ask     func(ctx context.Context, m model, prompt string) (string, error)
	isOn    atomic.Bool
	waiting chan func() (*trainingRaw, error)
	saved   chan struct{} // 저장하는 일이 끝나면 닫힌다
}

func newTrainingLog(db *pgxpool.Pool, box cipher.AEAD, g *gateway) *trainingLog {
	return &trainingLog{
		db: db, box: box, find: g.findInternal, ask: g.askInternal,
		waiting: make(chan func() (*trainingRaw, error), trainingQueue), saved: make(chan struct{}),
	}
}

// note는 방금 검사한 질문을 저장할 줄에 세운다. 줄이 가득 차면 기다리지 않고 버린다.
func (t *trainingLog) note(m *mask, id, source string) {
	if t == nil || !t.isOn.Load() || m == nil || m.checked == nil {
		return
	}
	recent := recentMessages(m.checked.fields)
	size := 0
	for _, message := range recent {
		size += len(message)
	}
	if size == 0 || size > maxTrainingBytes {
		return
	}
	g, score, created := m.checked.guards, m.Confidential, time.Now()
	read := func() (*trainingRaw, error) {
		question, result, err := readQuestion(recent, g)
		if err != nil || strings.TrimSpace(question.Text) == "" || utf8.RuneCountInString(question.Text) > maxTrainingText {
			return nil, err
		}
		if result == "pass" && score != nil && *score > confidentialLine {
			result = actLog
		}
		return &trainingRaw{ID: id, Created: created, Source: source, Result: result, Score: score, Question: question}, nil
	}
	select {
	case t.waiting <- read:
	default:
		log.Printf("학습용 보안 로그가 밀려 남기지 않음: id=%s", id)
	}
}

// recentMessages는 마지막 메시지와 그 앞의 네 개를 돌려준다. 앞의 것은 번호 앞에 있던 말을 볼 때만 쓴다.
// 마지막이 직원이 적은 글이 아니면 nil이다.
func recentMessages(fields map[string]json.RawMessage) []json.RawMessage {
	for _, name := range []string{"messages", "input"} {
		var text string
		if json.Unmarshal(fields[name], &text) == nil && text != "" {
			return []json.RawMessage{fields[name]}
		}
		var messages []json.RawMessage
		if json.Unmarshal(fields[name], &messages) != nil || len(messages) == 0 {
			continue
		}
		if newQuestion(map[string]json.RawMessage{name: fields[name]}) == "" {
			return nil
		}
		return messages[max(0, len(messages)-5):]
	}
	return nil
}

// readQuestion은 마지막 질문의 글과 그 안에서 찾은 정보, 이 질문에 정한 처리를 돌려준다.
func readQuestion(recent []json.RawMessage, g guards) (q trainingQuestion, result string, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("질문을 읽다가 중단됨: %T", p)
		}
	}()
	last := recent[len(recent)-1]
	if json.Unmarshal(last, &q.Text) != nil {
		var message struct{ Content json.RawMessage }
		if err := json.Unmarshal(last, &message); err != nil {
			return q, "", err
		}
		q.Text = extractContentText(message.Content)
	}

	// 마지막 메시지 바로 앞에 있던 말을 찾는다. "계좌번호는?" 다음에 온 번호를 알아볼 때 쓴다
	var befores []string
	collect := func(text, before string) string { befores = append(befores, before); return text }
	if _, err := walkJSON(last, "", collect); err != nil {
		return q, "", err
	}
	inLast, all := len(befores), slices.Concat([]byte("["), bytes.Join(rawBytes(recent), []byte(",")), []byte("]"))
	befores = nil
	if _, err := walkJSON(all, "", collect); err != nil {
		return q, "", err
	}
	before := ""
	if inLast > 0 {
		before = befores[len(befores)-inLast]
	}

	// 가드레일이 정한 처리와, 처리와 상관없이 들어 있는 모든 정보를 따로 본다
	judged, every := newMask(g), newMask(g.maskAll())
	for _, m := range []*mask{judged, every} {
		if _, err := walkValues(last, before, place{key: "content"}, m.hide); err != nil {
			return q, "", err
		}
	}
	for value, label := range every.labels {
		q.Found = append(q.Found, foundValue{Kind: every.kinds[label], Text: value})
	}
	slices.SortFunc(q.Found, func(a, b foundValue) int { return strings.Compare(a.Kind+a.Text, b.Kind+b.Text) })
	q.PeopleChecked = slices.ContainsFunc(g, func(r rule) bool { return r.people != nil })

	switch {
	case len(judged.blocked) > 0:
		result = actBlock
	case len(judged.Counts) > 0:
		result = actMask
	case len(judged.Logged) > 0:
		result = actLog
	default:
		result = "pass"
	}
	return q, result, nil
}

func rawBytes(messages []json.RawMessage) [][]byte {
	all := make([][]byte, len(messages))
	for i, message := range messages {
		all[i] = message
	}
	return all
}

// maskAll은 모든 항목을 가리기로 바꾼다. 회사가 끈 기본 번호 검사도 넣어, 학습용 문장에 실제 번호가 남지 않게 한다.
func (g guards) maskAll() guards {
	all := slices.Clone(g)
	for i := range all {
		all[i].Action, all[i].exceptions = actMask, nil
		if all[i].BuiltIn {
			all[i].skips = nil
		}
	}
	for _, kind := range []string{kindResident, kindCard, kindKey, kindPhone, kindEmail, kindAccount, kindPassport, kindLicense, kindPassword} {
		if !slices.ContainsFunc(all, func(r rule) bool { return r.BuiltIn && r.Kind == kind }) {
			all = append(all, rule{Kind: kind, Action: actMask, BuiltIn: true})
		}
	}
	return all
}

// watch는 서버가 꺼질 때까지 질문을 저장하고, 기간이 지난 원문을 지우고, 사내 AI에게 확인받는다.
func (t *trainingLog) watch(ctx context.Context) {
	go t.saveAll(ctx)
	tick := time.NewTicker(trainingEvery)
	defer tick.Stop()
	var pauseUntil time.Time
	for {
		if err := t.refresh(ctx); err != nil && ctx.Err() == nil {
			log.Printf("학습용 보안 로그의 설정을 읽지 못해 남기지 않음: %v", err)
		}
		for ctx.Err() == nil && t.box != nil && time.Now().After(pauseUntil) {
			done, err := t.checkOne(ctx)
			if err != nil {
				log.Printf("학습용 보안 로그를 확인하지 못함: %v", err)
				pauseUntil = time.Now().Add(time.Minute) // 사내 AI가 꺼져 있으면 잠시 쉬었다가 다시 본다
			}
			if !done {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// refresh는 설정을 읽고 기간이 지난 원문을 지운다. 사내 AI가 등록되지 않았으면 확인할 수 없으므로 원문을 모으지 않는다.
func (t *trainingLog) refresh(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var isOn bool
	err := t.db.QueryRow(ctx, `SELECT is_on FROM security_training_settings`).Scan(&isOn)
	if err == nil {
		_, err = t.db.Exec(ctx, `
			DELETE FROM security_training_raws
			WHERE created_at < now() - make_interval(days => (SELECT keep_days FROM security_training_settings))
			   OR tries >= $1`, maxTrainingTries)
	}
	if err != nil {
		t.isOn.Store(false)
		return err
	}
	if isOn = isOn && t.box != nil; isOn {
		_, failed := t.find(ctx)
		isOn = failed == nil
	}
	t.isOn.Store(isOn)
	return nil
}

func (t *trainingLog) saveAll(ctx context.Context) {
	defer close(t.saved)
	for {
		select {
		case <-ctx.Done():
			return
		case read := <-t.waiting:
			t.save(read)
		}
	}
}

// finish는 서버가 꺼지기 전에 줄에 남은 질문을 저장한다. 요청을 모두 마친 뒤에 부른다.
func (t *trainingLog) finish() {
	<-t.saved
	for until := time.Now().Add(5 * time.Second); time.Now().Before(until); {
		select {
		case read := <-t.waiting:
			t.save(read)
		default:
			return
		}
	}
}

func (t *trainingLog) save(read func() (*trainingRaw, error)) {
	raw, err := read()
	if err == nil && raw != nil && t.isOn.Load() {
		err = t.insert(raw)
	}
	if err != nil {
		log.Printf("학습용 보안 로그 저장 실패: %v", err)
	}
}

func (t *trainingLog) insert(raw *trainingRaw) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sealed, err := sealJSON(t.box, "training-raw:"+raw.ID, raw.Question)
	if err != nil {
		return err
	}
	_, err = t.db.Exec(ctx, `
		INSERT INTO security_training_raws (id, created_at, source, result, confidential_score, sealed_question)
		VALUES ($1, $2, $3, $4, $5, $6)`,
		raw.ID, raw.Created, raw.Source, raw.Result, raw.Score, sealed)
	return err
}

func sealJSON(box cipher.AEAD, name string, value any) ([]byte, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return sealKey(box, name, string(data))
}

// errUnreadable은 사내 AI가 답했지만 쓸 수 없다는 뜻이다. 답에 원문이 있을 수 있어 내용은 적지 않는다.
var errUnreadable = errors.New("사내 AI의 답을 읽을 수 없음")

// checkOne은 가장 오래된 원문 하나를 확인한다. 확인할 것이 없으면 done이 false다.
func (t *trainingLog) checkOne(ctx context.Context) (done bool, err error) {
	m, failed := t.find(ctx)
	if failed != nil {
		return false, nil
	}
	var raw trainingRaw
	var sealed []byte
	// 게이트웨이 여러 대가 같은 질문을 확인하지 않게 먼저 표시한다
	err = t.db.QueryRow(ctx, `
		UPDATE security_training_raws SET claimed_at = now() WHERE id = (
			SELECT id FROM security_training_raws
			WHERE tries < $1 AND (claimed_at IS NULL OR claimed_at < now() - interval '5 minutes')
			ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
		) RETURNING id::text, created_at, source, result, confidential_score, sealed_question`, maxTrainingTries,
	).Scan(&raw.ID, &raw.Created, &raw.Source, &raw.Result, &raw.Score, &sealed)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	review, err := t.review(ctx, m, &raw, sealed)
	if errors.Is(err, errUnreadable) {
		log.Printf("학습용 보안 로그를 확인하지 못함: id=%s: %v", raw.ID, err)
		_, err = t.db.Exec(ctx, `UPDATE security_training_raws SET tries = tries + 1 WHERE id = $1`, raw.ID)
		return err == nil, err
	}
	if err != nil {
		return false, err
	}
	sample, err := sealJSON(t.box, "training:"+raw.ID, makeSample(raw.Question, review))
	if err != nil {
		return false, err
	}
	// 학습용 문장을 남기는 것과 원문을 지우는 것은 함께 성공하거나 함께 실패한다
	return true, pgx.BeginFunc(ctx, t.db, func(tx pgx.Tx) error {
		gone, err := tx.Exec(ctx, `DELETE FROM security_training_raws WHERE id = $1`, raw.ID)
		if err != nil || gone.RowsAffected() == 0 {
			return err // 그사이 관리자가 지웠으면 남기지 않는다
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO security_training_logs (id, created_at, source, result, confidential_score, is_confidential, checked_by, sealed_sample)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			raw.ID, raw.Created, raw.Source, raw.Result, raw.Score, *review.Confidential, m.Name, sample)
		return err
	})
}

// review는 원문을 풀어 사내 AI에게 묻는다.
func (t *trainingLog) review(ctx context.Context, m model, raw *trainingRaw, sealed []byte) (trainingReview, error) {
	text, err := openKey(t.box, "training-raw:"+raw.ID, sealed)
	if err != nil || json.Unmarshal([]byte(text), &raw.Question) != nil {
		return trainingReview{}, fmt.Errorf("저장한 원문을 풀지 못함: %w", errUnreadable)
	}
	prompt, err := reviewPrompt(raw.Question)
	if err != nil {
		return trainingReview{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, trainingAnswer)
	defer cancel()
	answer, err := t.ask(ctx, m, prompt)
	if err != nil {
		return trainingReview{}, err
	}
	return readReview(answer)
}

// askInternal은 사내 AI에게 묻고 답의 글만 돌려준다. 원문이 들어 있으므로 회사 밖의 모델에는 보내지 않는다.
func (g *gateway) askInternal(ctx context.Context, m model, prompt string) (string, error) {
	if !g.providers[m.Provider].Local {
		return "", errors.New("사내 AI가 아님")
	}
	p, key, failed := g.connect(ctx, m)
	if failed != nil {
		return "", failed
	}
	body, err := json.Marshal(object{
		"model": internalAlias, "temperature": 0, "max_completion_tokens": 2000,
		"messages": []object{{"role": "user", "content": prompt}},
	})
	if err != nil {
		return "", err
	}
	req, err := parseChat(body)
	if err != nil {
		return "", err
	}
	out, _, _, err := p.newRequest(m, req, key)
	if err != nil {
		return "", err
	}
	resp, err := g.client.Do(out.WithContext(ctx))
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusBadRequest { // 이 질문만 처리하지 못한 것이다. 예: 너무 긴 질문
			return "", errUnreadable
		}
		return "", fmt.Errorf("사내 AI 응답 %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return "", err
	}
	if data, _, err = p.readAnswer(data); err != nil {
		return "", errUnreadable
	}
	var answer struct {
		Choices []struct {
			Message struct{ Content string }
		}
	}
	if json.Unmarshal(data, &answer) != nil || len(answer.Choices) == 0 {
		return "", errUnreadable
	}
	return answer.Choices[0].Message.Content, nil
}
