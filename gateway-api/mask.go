package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// mask는 요청 하나에서 가린 번호와 이름표의 짝이다. 메모리에만 두고 저장하지 않는다.
type mask struct {
	Counts       map[string]int    // 막거나 가린 서로 다른 값의 종류별 개수. 기록에 남긴다
	Logged       map[string]int    // "기록만" 하는 항목에 걸린 서로 다른 값의 종류별 개수
	Confidential *float64          // 질문이 회사 기밀인 정도(0~1). 검사하지 않았으면 nil
	ExceptionIDs []int64           // 질문을 통과시킨 보안 예외의 번호
	InternalOnly bool              // 사내 AI로만 보내게 승인한 정보가 들어 있다
	checked      *checkedQuestion  // 가리기 전의 요청. 학습용 보안 로그를 켰을 때만 쓴다
	guards       guards            // 적용할 가드레일 항목
	blocked      []*rule           // 걸린 항목 중에서 막는 것
	seen         map[string]bool   // Logged에 이미 센 값
	labels       map[string]string // 번호 → 이름표
	kinds        map[string]string // 이름표 → 종류
	numbers      map[string]string // 이름표 → 번호
	last         map[string]int    // 종류별로 마지막에 쓴 순번
	taken        map[string]bool   // 요청에 원래 있던 이름표. 다른 번호로 바뀌지 않게 쓰지 않는다
}

func newMask(g guards) *mask {
	return &mask{
		Counts: map[string]int{}, Logged: map[string]int{}, guards: g, seen: map[string]bool{},
		labels: map[string]string{}, kinds: map[string]string{}, numbers: map[string]string{}, last: map[string]int{}, taken: map[string]bool{},
	}
}

// errBlocked는 밖으로 보내면 안 되는 번호나 키가 있다는 뜻이다. 원문은 담지 않는다.
type errBlocked struct {
	kinds  []string
	counts map[string]int // 종류별 건수. 같은 값은 한 건으로 센다
}

// Error는 직원에게 그대로 보인다. 모든 검사 대상이 같은 문장을 쓴다.
func (e errBlocked) Error() string {
	found := make([]string, len(e.kinds))
	for i, kind := range e.kinds {
		// 같은 값이 다른 종류로 먼저 세어졌으면 0일 수 있다
		found[i] = fmt.Sprintf("%s %d건", kind, max(e.counts[kind], 1))
	}
	return strings.Join(found, ", ") + "이 있어 보내지 않았습니다. 삭제 후 다시 질문해 주세요"
}

// forTools는 Claude Code 같은 개발 도구에 보낼 안내다. 챗봇과 달리 막힌 메시지를 대화에서 빼 주지 않아 다음 질문도 막힌다.
func (e errBlocked) forTools() string {
	return e.Error() + ". 지난 대화에 남아 있으면 그 메시지도 빼야 합니다"
}

var errNumberInLabel = errors.New("prism의 task, prompt_version, user에는 개인정보 번호, 이메일, API 키를 넣을 수 없습니다. 직원은 사번 같은 내부 ID로 적으세요")

// checkNumbers는 LLM에 보낼 내용을 검사한다. 가리기로 정한 값은 req 안에서 이름표로 바꾼다.
// 오류가 나면 요청을 보내면 안 된다. 테스트에서는 고장 난 함수를 넣는다.
type checkNumbers func(ctx context.Context, req *chatRequest) (*mask, error)

// checkWith는 저장된 가드레일과 직원의 보안 예외로 검사한다. 설정을 읽지 못하면 오류를 돌려줘 요청이 나가지 않게 한다.
func checkWith(load loadRules, exceptions findExceptions, ask findPeople, score scoreQuestion) checkNumbers {
	return func(ctx context.Context, req *chatRequest) (*mask, error) {
		loading, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		rules, err := load(loading)
		if err != nil {
			return nil, fmt.Errorf("가드레일을 읽지 못함: %w", err)
		}
		g, err := guards(rules).withExceptions(ctx, req, exceptions).withPeople(ctx, req.fields, ask)
		if err != nil {
			return nil, err
		}
		// 기록만 하는 점수라 매기지 못해도 질문은 보낸다. 가리면 글이 바뀌므로 먼저 매긴다
		confidential, err := g.confidential(ctx, newQuestion(req.fields), score)
		if err != nil {
			log.Printf("기밀 점수를 매기지 못함: %v", err)
		}
		original := maps.Clone(req.fields) // 가릴 때는 항목을 새 글로 바꾸므로 원래 글은 그대로 남는다
		m, err := maskRequest(req, g)
		if m != nil {
			m.checked = &checkedQuestion{fields: original, guards: g}
		}
		if m != nil && confidential != nil {
			m.Confidential = confidential
			if *confidential > confidentialLine {
				m.Logged[kindConfidential]++
			}
		}
		return m, err
	}
}

func maskRequest(req *chatRequest, g guards) (m *mask, err error) {
	defer func() {
		// 검사하다 코드가 고장 나도 요청이 나가지 않게 한다. 값에 원문이 있을 수 있어 종류만 남긴다
		if p := recover(); p != nil {
			err = fmt.Errorf("번호 검사가 중단됨: %T", p)
		}
	}()
	for _, label := range []string{req.Prism.Task, req.Prism.PromptVersion, req.Prism.User, req.Prism.RunID} {
		if len(findSensitive(label, "")) > 0 {
			return newMask(g), errNumberInLabel
		}
	}
	return maskFields(req.fields, g)
}

// maskFields는 JSON 요청에서 model과 prism을 뺀 모든 글과 숫자를 검사한다.
// /v1/messages와 /v1/responses의 요청도 같은 기준으로 검사한다.
func maskFields(fields map[string]json.RawMessage, g guards) (m *mask, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("번호 검사가 중단됨: %T", p)
		}
	}()
	m = newMask(g)

	// 항목 순서를 고정해, 같은 요청이면 항상 같은 이름표를 쓴다
	var names []string
	for name := range fields {
		if name != "model" && name != "prism" {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	for _, name := range names {
		if _, err := walkJSON(fields[name], "", m.noteLabels); err != nil {
			return m, err
		}
	}
	for _, name := range names {
		masked, err := walkRequest(fields[name], name, m.hide)
		if err != nil {
			return m, err
		}
		fields[name] = masked
	}

	if len(m.blocked) > 0 {
		e := errBlocked{counts: m.Counts}
		for _, r := range m.blocked {
			e.kinds = append(e.kinds, r.Kind)
		}
		slices.Sort(e.kinds)
		e.kinds = slices.Compact(e.kinds)
		return m, e
	}
	return m, nil
}

// maxLabel은 이름표 하나의 가장 긴 바이트 수다. 한글을 글자 코드로 적으면 한 글자가 6바이트다
const maxLabel = 160

var labelPattern = regexp.MustCompile(`\[[^\[\]]{1,60}_\d+\]`)

func (m *mask) noteLabels(text, _ string) string {
	for _, label := range labelPattern.FindAllString(text, -1) {
		m.taken[label] = true
	}
	return text
}

// hide는 글에서 막거나 가릴 값을 이름표로 바꾼다. "기록만" 하는 값은 세기만 한다.
func (m *mask) hide(text, before string, isContent bool) string {
	m.noteExceptions(text, before, isContent)
	var out strings.Builder
	done := 0
	for _, n := range m.guards.find(text, before, isContent) {
		value := text[n.Start:n.End]
		if n.rule.Action == actLog {
			if key := n.Kind + " " + value; !m.seen[key] {
				m.seen[key] = true
				m.Logged[n.Kind]++
			}
			continue
		}
		if n.rule.Action == actBlock && !slices.Contains(m.blocked, n.rule) {
			m.blocked = append(m.blocked, n.rule)
		}
		out.WriteString(text[done:n.Start])
		out.WriteString(m.labelFor(n.Kind, value))
		done = n.End
	}
	if done == 0 {
		return text
	}
	out.WriteString(text[done:])
	return out.String()
}

// labelFor는 같은 번호에 항상 같은 이름표를 준다.
func (m *mask) labelFor(kind, number string) string {
	if label, ok := m.labels[number]; ok {
		return label
	}
	m.Counts[kind]++
	label := ""
	for label == "" || m.taken[label] {
		m.last[kind]++
		label = fmt.Sprintf("[%s_%d]", labelName(kind), m.last[kind])
	}
	m.labels[number], m.kinds[label] = label, kind
	// 답변에서 찾을 때는 소문자로 바꿔 견준다
	m.numbers[strings.ToLower(label)] = number
	// LLM이 도구 인자의 한글을 "\uc804" 같은 글자 코드로 적기도 한다
	m.numbers[strings.ToLower(strings.Trim(strconv.QuoteToASCII(label), `"`))] = number
	return label
}

// inLast는 마지막 메시지에서 가린 값의 종류별 건수를 HTTP 헤더에 넣을 수 있는 글(전화번호=2&이메일=1을 URL 형식으로 바꾼 것)로 돌려준다.
// 챗봇은 지난 대화를 매번 함께 보내므로, 전체를 세면 가릴 것이 없는 질문에도 안내가 나온다.
func (m *mask) inLast(messages json.RawMessage) string {
	var list []json.RawMessage
	if len(m.kinds) == 0 || json.Unmarshal(messages, &list) != nil || len(list) == 0 {
		return ""
	}
	last, counts := string(list[len(list)-1]), map[string]int{}
	for label, kind := range m.kinds {
		if strings.Contains(last, label) {
			counts[kind]++
		}
	}
	found := url.Values{}
	for kind, count := range counts {
		found.Set(kind, strconv.Itoa(count))
	}
	return found.Encode()
}

// labelName은 항목 이름에서 이름표나 JSON의 모양을 깨는 글자를 뺀다.
func labelName(kind string) string {
	return strings.Map(func(r rune) rune {
		if strings.ContainsRune("[]\"\\", r) || r < ' ' {
			return -1
		}
		return r
	}, kind)
}

// restore는 이름표를 번호로 되돌린다. last가 false면 뒤에 글이 더 온다는 뜻이고,
// 끝부분이 이름표의 시작일 수 있으면 held로 돌려준다. 다음 조각과 이어서 다시 넣어야 한다.
func (m *mask) restore(text string, last bool) (out, held string) {
	var done strings.Builder
	for {
		open := strings.IndexByte(text, '[')
		if open < 0 {
			done.WriteString(text)
			return done.String(), ""
		}
		done.WriteString(text[:open])
		text = text[open:]

		if end := strings.IndexByte(text[:min(len(text), maxLabel)], ']'); end >= 0 {
			if number, ok := m.numbers[strings.ToLower(text[:end+1])]; ok {
				done.WriteString(number)
				text = text[end+1:]
				continue
			}
		} else if !last && m.startsLabel(strings.ToLower(text)) {
			return done.String(), text
		}
		done.WriteByte('[')
		text = text[1:]
	}
}

func (m *mask) startsLabel(text string) bool {
	if len(text) > maxLabel {
		return false
	}
	for label := range m.numbers {
		if strings.HasPrefix(label, text) {
			return true
		}
	}
	return false
}

// restoreAnswer는 완성된 답변(OpenAI 형식)의 이름표를 모두 되돌린다.
func (m *mask) restoreAnswer(body []byte) ([]byte, error) {
	if len(m.numbers) == 0 {
		return body, nil
	}
	return walkJSON(body, "", func(text, _ string) string {
		out, _ := m.restore(text, true)
		return out
	})
}

// walkJSON은 JSON에 있는 글과 숫자를 하나씩 visit에 넘기고, 돌려받은 글로 바꾼다.
// 바뀌지 않은 부분은 순서까지 그대로 둔다. 도구 인자처럼 글 안에 든 JSON도 안쪽까지 본다.
// visit의 before는 바로 앞에 있던 글이다. {"은행":"국민","번호":"123…"}에서 단어를 볼 때 쓴다.
func walkJSON(raw []byte, before string, visit func(text, before string) string) ([]byte, error) {
	return walkValues(raw, before, place{}, func(text, before string, _ bool) string { return visit(text, before) })
}

// walkRequest는 요청 항목 하나를 살펴본다. visit의 isContent는 사람이나 도구가 적은 내용인지 알려 준다.
// "role"의 "user"나 항목 이름처럼 형식을 이루는 글이면 false다.
func walkRequest(raw []byte, name string, visit func(text, before string, isContent bool) string) ([]byte, error) {
	return walkValues(raw, "", place{key: name}, visit)
}

// contentKeys는 값이 내용인 항목이다. OpenAI와 Anthropic 형식을 함께 적었다.
var contentKeys = map[string]bool{
	"content": true, "text": true, "arguments": true, "refusal": true, "description": true,
	"input": true, "output": true, "system": true, "instructions": true,
	// 코딩 도구가 명령을 실행하고 파일을 고친 내용
	"command": true, "commands": true, "stdout": true, "stderr": true, "diff": true,
}

// notBase64는 파일을 글자로 바꾼 값(base64)에 없는 글자를 찾는다. "data"에는 파일과 글이 모두 올 수 있다.
var notBase64 = regexp.MustCompile(`[^0-9A-Za-z+/=_-]`)

// place는 JSON에서 지금 보고 있는 자리다.
type place struct {
	key  string // 바로 앞에 있던 항목 이름
	list bool   // 배열 안이다
	all  bool   // 이 안의 글은 이름까지 모두 내용이다. 도구 인자나 글 안에 든 JSON이 그렇다
}

func walkValues(raw []byte, before string, at place, visit func(text, before string, isContent bool) string) ([]byte, error) {
	var out bytes.Buffer
	var outer []place
	for i := 0; i < len(raw); {
		start, text := i, ""
		switch c := raw[i]; {
		case c == '"':
			for i++; i < len(raw) && raw[i] != '"'; i++ {
				if raw[i] == '\\' {
					i++
				}
			}
			i++
			if i > len(raw) {
				return nil, errors.New("닫히지 않은 문자열")
			}
			if json.Unmarshal(raw[start:i], &text) != nil {
				return nil, errors.New("읽을 수 없는 문자열")
			}
		case isDigit(c) || c == '-':
			for i < len(raw) && (isDigit(raw[i]) || strings.IndexByte("+-.eE", raw[i]) >= 0) {
				i++
			}
			text = string(raw[start:i])
			if onlyDigits(text) != text {
				out.WriteString(text) // 음수와 소수는 번호가 아니다
				continue
			}
		default:
			switch c {
			case '{':
				outer = append(outer, at)
				// 도구 인자의 input은 객체이고, /v1/responses의 input은 메시지의 배열이다
				at = place{all: at.all || at.key == "input" && !at.list}
			case '[':
				outer = append(outer, at)
				at.list = true
			case '}', ']':
				if len(outer) > 0 {
					at, outer = outer[len(outer)-1], outer[:len(outer)-1]
				}
			}
			out.WriteByte(c)
			i++
			continue
		}
		isContent := at.all || contentKeys[at.key] || at.key == "data" && notBase64.MatchString(text)
		if raw[start] == '"' && isKey(raw[i:]) {
			at.key, at.list, isContent = text, false, at.all
		}

		changed := text
		if inner := strings.TrimSpace(text); inner != "" && (inner[0] == '{' || inner[0] == '[') && json.Valid([]byte(inner)) {
			nested, err := walkValues([]byte(text), before, place{all: isContent}, visit)
			if err != nil {
				return nil, err
			}
			changed = string(nested)
		} else {
			changed = visit(text, before, isContent)
		}
		if changed == text {
			out.Write(raw[start:i])
		} else if err := writeJSONTo(&out, changed); err != nil {
			return nil, err
		}
		before = tail(before+" "+tail(text, 20), 40) // 메시지 사이의 "role", "content"만큼 여유를 둔다
	}
	return out.Bytes(), nil
}

// isKey는 바로 뒤에 ":"이 오는지, 곧 앞의 글이 항목 이름인지 확인한다.
func isKey(rest []byte) bool {
	for _, c := range rest {
		if strings.IndexByte(" \t\r\n", c) < 0 {
			return c == ':'
		}
	}
	return false
}

// writeJSONTo는 <, >, &를 글자 코드로 바꾸지 않고 JSON으로 적는다.
func writeJSONTo(out *bytes.Buffer, value any) error {
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return err
	}
	out.Truncate(out.Len() - 1) // Encode가 붙인 줄바꿈을 뺀다
	return nil
}
