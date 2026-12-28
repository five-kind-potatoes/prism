package main

import (
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// Prism이 찾는 번호의 종류다. 이 이름이 이름표와 기록에 그대로 쓰인다.
const (
	kindResident = "주민등록번호"
	kindCard     = "카드번호"
	kindPhone    = "전화번호"
	kindAccount  = "계좌번호"
)

// isBlocked가 true인 번호와 키는 가려서 보내지 않고 요청을 차단한다.
func isBlocked(kind string) bool { return kind == kindResident || kind == kindCard || kind == kindKey }

// foundNumber는 글에서 찾은 번호나 키 하나다. 원문은 text[Start:End]에 있다.
type foundNumber struct {
	Kind       string
	Start, End int
}

const (
	// 정규식의 [ ] 안에서 맨 앞에 둔다. 다른 글자 뒤에 오면 '-'가 범위를 뜻하게 된다
	hyphens = `-‐‑‒–—−`
	sep     = `[ \x{a0}]?[` + hyphens + `.]?[ \x{a0}]?` // 숫자 묶음 사이에 올 수 있는 것
)

var (
	residentPattern = regexp.MustCompile(`^\d{6}` + sep + `[1-8]\d{6}`)
	cardPattern     = regexp.MustCompile(`^(?:3[47]\d{2}` + sep + `\d{6}` + sep + `\d{5}|[2-69]\d{3}` + sep + `\d{4}` + sep + `\d{4}` + sep + `\d{4})`)
	phonePattern    = regexp.MustCompile(`^(?:` +
		`(?:01[016789]|050\d|070|080|02|0[3-6][1-5])\)?` + sep + `\d{3,4}` + sep + `\d{4}|` +
		`\+?82` + sep + `(?:\(0\)|0)?` + sep + `(?:1[016789]|70|2|[3-6][1-5])\)?` + sep + `\d{3,4}` + sep + `\d{4})`)
	accountPattern = regexp.MustCompile(`^\d{2,6}(?:[` + hyphens + `]\d{1,8}){2,3}`)
	// 근처에 계좌를 뜻하는 단어가 있을 때만 쓰는, 더 느슨한 기준이다
	looseAccountPattern = regexp.MustCompile(`^\d{2,14}(?:[` + hyphens + `]\d{1,8}){0,3}`)
	datePattern         = regexp.MustCompile(`^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:-|$)`)
	escapePattern       = regexp.MustCompile(`\\u[0-9a-fA-F]{0,4}$`)
)

var (
	accountWords  = []string{"계좌", "입금", "송금", "이체", "은행", "뱅크", "농협", "수협", "신협", "새마을", "우체국", "신한", "카뱅", "케뱅", "토스", "kb", "ibk", "account", "bank"}
	residentWords = []string{"주민", "등록번호"}
)

// findNumbers는 글에서 네 가지 번호를 찾는다. before는 이 글 바로 앞에 있던 글로, 근처 단어를 볼 때만 쓴다.
func findNumbers(text, before string) []foundNumber {
	var found []foundNumber
	for i := 0; i < len(text); {
		// 숫자와 구분 기호가 이어진 덩어리만 살펴본다. 나머지는 빠르게 건너뛴다
		end, digits := i, 0
		for end < len(text) {
			r, size := utf8.DecodeRuneInString(text[end:])
			if isDigit(text[end]) {
				digits++
			} else if !strings.ContainsRune("+(). \u00a0"+hyphens, r) {
				break
			}
			end += size
		}
		if end == i {
			_, size := utf8.DecodeRuneInString(text[i:])
			i += size
			continue
		}
		if digits < 9 { // 가장 짧은 번호가 9자리다
			i = end
			continue
		}
		for i < end {
			if n, ok := numberAt(text, i, before); ok {
				found = append(found, n)
				i = n.End
			} else {
				i++
			}
		}
	}
	return found
}

// numberAt은 text[start:]가 번호로 시작하는지 확인한다.
func numberAt(text string, start int, before string) (foundNumber, bool) {
	none := foundNumber{}
	if !isDigit(text[start]) && text[start] != '+' {
		return none, false
	}
	// JSON이 글자로 들어 있으면 "\ud654010-…"처럼 글자 코드 바로 뒤에 번호가 붙을 수 있다
	escape := escapePattern.FindString(text[max(0, start-6):start])
	if escape != "" && len(escape) < 6 {
		return none, false // 글자 코드의 중간이다
	}
	if escape == "" && hasDigit(wordBefore(text, start)) {
		return none, false // 더 긴 숫자나 "a1b2…" 같은 식별자의 일부다
	}

	rest := text[start:min(len(text), start+64)] // 가장 긴 번호도 64바이트를 넘지 않는다
	near := func(words []string) bool {
		close := before + " " + tail(text[:start], 20) + head(text[start:], 40)
		return containsAny(strings.ToLower(close), words)
	}
	try := func(kind string, pattern *regexp.Regexp, valid func(number, digits string) bool) (foundNumber, bool) {
		length := len(pattern.FindString(rest))
		if length == 0 {
			return none, false
		}
		end, number := start+length, rest[:length]
		digits := onlyDigits(number)
		if hasDigit(wordAfter(text, end)) || digits == number && inDecimal(text, start, end) || !valid(number, digits) {
			return none, false
		}
		return foundNumber{kind, start, end}, true
	}

	if n, ok := try(kindResident, residentPattern, func(number, digits string) bool {
		return validBirth(digits) && (digits != number || !looksLikeTime(digits) || near(residentWords))
	}); ok {
		return n, true
	}
	if n, ok := try(kindCard, cardPattern, func(_, digits string) bool { return luhn(digits) }); ok {
		return n, true
	}
	if n, ok := try(kindPhone, phonePattern, func(string, string) bool { return true }); ok {
		return n, true
	}
	account := func(shortest int) func(number, digits string) bool {
		return func(number, digits string) bool {
			// "a-110-…"는 계좌일 수 있지만 "1-110-…"는 더 긴 번호의 일부다
			inLonger := start > 1 && text[start-1] == '-' && isDigit(text[start-2]) ||
				start+len(number)+1 < len(text) && text[start+len(number)] == '-' && isDigit(text[start+len(number)+1])
			return len(digits) >= shortest && len(digits) <= 14 && !inLonger && !datePattern.MatchString(number)
		}
	}
	if n, ok := try(kindAccount, accountPattern, account(11)); ok {
		return n, true
	}
	if near(accountWords) {
		return try(kindAccount, looseAccountPattern, account(10))
	}
	return none, false
}

// validBirth는 앞 6자리가 날짜이고, 뒷자리의 첫 숫자가 나타내는 세기와 맞는지 확인한다.
// 2020년 10월부터 받은 번호에는 검증 계산이 맞지 않을 수 있어 계산으로 거르지 않는다.
func validBirth(digits string) bool {
	century := "19"
	if strings.ContainsRune("3478", rune(digits[6])) {
		century = "20"
	}
	birth, err := time.Parse("20060102", century+digits[:6])
	return err == nil && !birth.After(time.Now())
}

// looksLikeTime은 13자리 숫자가 최근 1년 안팎의 시각(1970년부터 센 밀리초)인지 확인한다.
// 2027년의 시각은 1801…처럼 시작해 주민등록번호와 모양이 같다.
func looksLikeTime(digits string) bool {
	var ms int64
	for _, d := range digits {
		ms = ms*10 + int64(d-'0')
	}
	return time.Since(time.UnixMilli(ms)).Abs() < 366*24*time.Hour
}

// luhn은 카드번호의 마지막 자리가 앞자리로 계산한 값과 맞는지 확인한다.
func luhn(digits string) bool {
	sum := 0
	for i := range len(digits) {
		d := int(digits[len(digits)-1-i] - '0')
		if i%2 == 1 {
			if d *= 2; d > 9 {
				d -= 9
			}
		}
		sum += d
	}
	return sum%10 == 0
}

// inDecimal은 붙여 쓴 숫자가 "0.4111111111111111" 같은 소수의 일부인지 확인한다.
func inDecimal(text string, start, end int) bool {
	return start > 1 && text[start-1] == '.' && isDigit(text[start-2]) ||
		end+1 < len(text) && text[end] == '.' && isDigit(text[end+1])
}

func isDigit(c byte) bool { return '0' <= c && c <= '9' }

func isWord(c byte) bool { return isDigit(c) || 'a' <= c|0x20 && c|0x20 <= 'z' }

func hasDigit(s string) bool { return strings.ContainsAny(s, "0123456789") }

// wordBefore와 wordAfter는 번호에 바로 붙어 있는 영문자와 숫자를 최대 32자 돌려준다.
func wordBefore(text string, start int) string {
	i := start
	for i > 0 && start-i < 32 && isWord(text[i-1]) {
		i--
	}
	return text[i:start]
}

func wordAfter(text string, end int) string {
	i := end
	for i < len(text) && i-end < 32 && isWord(text[i]) {
		i++
	}
	return text[end:i]
}

func onlyDigits(s string) string {
	return strings.Map(func(r rune) rune {
		if '0' <= r && r <= '9' {
			return r
		}
		return -1
	}, s)
}

func containsAny(text string, words []string) bool {
	return slices.ContainsFunc(words, func(word string) bool { return strings.Contains(text, word) })
}

// tail과 head는 글의 끝과 처음에서 최대 n글자를 돌려준다.
func tail(text string, n int) string {
	i := len(text)
	for ; n > 0 && i > 0; n-- {
		_, size := utf8.DecodeLastRuneInString(text[:i])
		i -= size
	}
	return text[i:]
}

func head(text string, n int) string {
	i := 0
	for ; n > 0 && i < len(text); n-- {
		_, size := utf8.DecodeRuneInString(text[i:])
		i += size
	}
	return text[:i]
}
