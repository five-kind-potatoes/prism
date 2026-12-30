package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// mask는 요청 하나에서 가린 번호와 이름표의 짝이다. 메모리에만 두고 저장하지 않는다.
type mask struct {
	Counts  map[string]int    // 종류별로 찾은 서로 다른 번호의 개수. 기록에 남긴다
	labels  map[string]string // 번호 → 이름표
	numbers map[string]string // 이름표 → 번호
	last    map[string]int    // 종류별로 마지막에 쓴 순번
	taken   map[string]bool   // 요청에 원래 있던 이름표. 다른 번호로 바뀌지 않게 쓰지 않는다
}

func newMask() *mask {
	return &mask{map[string]int{}, map[string]string{}, map[string]string{}, map[string]int{}, map[string]bool{}}
}

// errBlocked는 밖으로 보내면 안 되는 번호나 키가 있다는 뜻이다. 원문은 담지 않는다.
type errBlocked struct{ kinds []string }

func (e errBlocked) Error() string {
	return strings.Join(e.kinds, ", ") + "가 있어 요청을 LLM에 보내지 않았습니다. " +
		"해당 내용을 빼고 다시 보내 주세요. 지난 대화에 남아 있으면 그 메시지도 빼야 합니다"
}

var errNumberInLabel = errors.New("prism의 task, prompt_version, user에는 개인정보 번호, 이메일, API 키를 넣을 수 없습니다. 직원은 사번 같은 내부 ID로 적으세요")

// checkNumbers는 LLM에 보낼 내용을 검사한다. 전화·계좌번호와 이메일은 req 안에서 이름표로 바꾼다.
// 오류가 나면 요청을 보내면 안 된다. 테스트에서는 고장 난 함수를 넣는다.
type checkNumbers func(req *chatRequest) (*mask, error)

func maskRequest(req *chatRequest) (m *mask, err error) {
	defer func() {
		// 검사하다 코드가 고장 나도 요청이 나가지 않게 한다. 값에 원문이 있을 수 있어 종류만 남긴다
		if p := recover(); p != nil {
			err = fmt.Errorf("번호 검사가 중단됨: %T", p)
		}
	}()
	for _, label := range []string{req.Prism.Task, req.Prism.PromptVersion, req.Prism.User} {
		if len(findSensitive(label, "")) > 0 {
			return newMask(), errNumberInLabel
		}
	}
	return maskFields(req.fields)
}

// maskFields는 JSON 요청의 model과 prism을 제외한 모든 문자열·숫자에서 개인정보와 키를 찾아 차단하거나 가린다.
// /v1/chat/completions뿐 아니라 /v1/messages, /v1/responses에서도 같은 기준으로 검사한다.
func maskFields(fields map[string]json.RawMessage) (m *mask, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("번호 검사가 중단됨: %T", p)
		}
	}()
	m = newMask()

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
		masked, err := walkJSON(fields[name], "", m.hide)
		if err != nil {
			return m, err
		}
		fields[name] = masked
	}

	var blocked []string
	for kind := range m.Counts {
		if isBlocked(kind) {
			blocked = append(blocked, kind)
		}
	}
	if len(blocked) > 0 {
		slices.Sort(blocked)
		return m, errBlocked{blocked}
	}
	return m, nil
}

var labelPattern = regexp.MustCompile(`\[(?:` + kindPhone + `|` + kindAccount + `|` + kindEmail + `)_\d+\]`)

func (m *mask) noteLabels(text, _ string) string {
	for _, label := range labelPattern.FindAllString(text, -1) {
		m.taken[label] = true
	}
	return text
}

// hide는 글에서 찾은 번호와 이메일을 이름표로 바꾼다.
func (m *mask) hide(text, before string) string {
	found := findSensitive(text, before)
	if len(found) == 0 {
		return text
	}
	var out strings.Builder
	done := 0
	for _, n := range found {
		out.WriteString(text[done:n.Start])
		out.WriteString(m.labelFor(n.Kind, text[n.Start:n.End]))
		done = n.End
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
		label = fmt.Sprintf("[%s_%d]", kind, m.last[kind])
	}
	m.labels[number] = label
	m.numbers[label] = number
	// LLM이 도구 인자의 한글을 "\uc804" 같은 글자 코드로 적기도 한다
	m.numbers[strings.Trim(strconv.QuoteToASCII(label), `"`)] = number
	return label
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

		if end := strings.IndexByte(text[:min(len(text), 64)], ']'); end >= 0 {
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
	if len(text) > 64 {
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
	var out bytes.Buffer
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
			out.WriteByte(c)
			i++
			continue
		}

		changed := text
		if inner := strings.TrimSpace(text); inner != "" && (inner[0] == '{' || inner[0] == '[') && json.Valid([]byte(inner)) {
			nested, err := walkJSON([]byte(text), before, visit)
			if err != nil {
				return nil, err
			}
			changed = string(nested)
		} else {
			changed = visit(text, before)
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
