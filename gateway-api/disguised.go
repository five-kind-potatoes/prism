package main

import (
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// "900101[-]1234567"이나 "9 0 0 1 0 1 1234567"처럼 사이에 기호를 끼워 넣은 번호를 찾는다.
// 글자나 쉼표, 줄바꿈이 끼면 다른 값이 나란히 있는 것과 구분할 수 없어 잇지 않는다.

const (
	maxGap    = 5  // 숫자 사이에 올 수 있는 기호의 수
	maxDigits = 16 // 가장 긴 번호(카드번호)의 자릿수
)

// digitGroup은 붙어 있는 숫자 한 묶음이다. gap은 바로 앞 묶음과의 사이에 있던 기호다.
type digitGroup struct {
	digits     string
	start, end int
	gap        string
}

func findDisguised(text, before string) []foundNumber {
	var found []foundNumber
	var chain []digitGroup
	flush := func() {
		found = append(found, numbersInChain(text, before, chain)...)
		chain = chain[:0]
	}
	last := 0 // 앞 묶음이 끝난 곳
	for i := 0; i < len(text); {
		if text[i] < utf8.RuneSelf && !isDigit(text[i]) {
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(text[i:])
		if _, ok := digitOf(r); !ok {
			i += size
			continue
		}
		group := digitGroup{start: i}
		var digits strings.Builder
		for i < len(text) {
			r, size := utf8.DecodeRuneInString(text[i:])
			d, ok := digitOf(r)
			if !ok {
				break
			}
			digits.WriteByte(d)
			i += size
		}
		group.digits, group.end = digits.String(), i
		if len(chain) > 0 {
			if isGap(text[last:group.start]) {
				group.gap = text[last:group.start]
			} else {
				flush()
			}
		}
		chain, last = append(chain, group), i
	}
	flush()
	return found
}

// digitOf는 전각 숫자(０~９)도 보통 숫자로 읽는다.
func digitOf(r rune) (byte, bool) {
	switch {
	case '0' <= r && r <= '9':
		return byte(r), true
	case '０' <= r && r <= '９':
		return byte('0' + r - '０'), true
	}
	return 0, false
}

func isGap(s string) bool {
	if len(s) > maxGap*utf8.UTFMax || utf8.RuneCountInString(s) > maxGap {
		return false
	}
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsNumber(r) || strings.ContainsRune(",，、\n\r\t", r) {
			return false
		}
	}
	return true
}

func numbersInChain(text, before string, chain []digitGroup) []foundNumber {
	var found []foundNumber
	for i := 0; i < len(chain); i++ {
		digits, best := "", 0
		var kind string
		for j := i; j < len(chain) && len(digits)+len(chain[j].digits) <= maxDigits; j++ {
			digits += chain[j].digits
			if k := disguisedKind(text, before, chain, i, j, digits); k != "" {
				kind, best = k, j
			}
		}
		if kind != "" {
			found = append(found, foundNumber{Kind: kind, Start: chain[i].start, End: chain[best].end})
			i = best
		}
	}
	return found
}

// disguisedKind는 chain[i]부터 chain[j]까지를 이은 digits가 어떤 번호인지 돌려준다. 번호가 아니면 빈 글이다.
func disguisedKind(text, before string, chain []digitGroup, i, j int, digits string) string {
	if len(digits) < 10 || hasDigit(wordBefore(text, chain[i].start)) || hasDigit(wordAfter(text, chain[j].end)) {
		return ""
	}
	groups := chain[i : j+1]
	var sizes []int
	for _, g := range groups {
		sizes = append(sizes, len(g.digits))
	}
	// 원래 끊어 쓰는 자리에만 기호가 있거나, 한 자리씩 떼어 놓은 곳이 있어야 한다
	usual := func(shapes ...[]int) bool {
		return slices.ContainsFunc(shapes, func(shape []int) bool { return slices.Equal(shape, sizes) }) ||
			slices.Contains(sizes, 1) && standsAlone(chain, i, j)
	}
	switch {
	case len(digits) == 13 && strings.ContainsRune("12345678", rune(digits[6])) && validBirth(digits) &&
		usual([]int{13}, []int{6, 7}, []int{6, 1, 6}, []int{2, 2, 2, 7}):
		return kindResident
	case (len(digits) == 16 && '2' <= digits[0] && digits[0] <= '9' && digits[0] != '7' && digits[0] != '8' ||
		len(digits) == 15 && (digits[:2] == "34" || digits[:2] == "37")) && luhn(digits) && !startsWithDate(digits) &&
		usual([]int{16}, []int{15}, []int{4, 4, 4, 4}, []int{4, 6, 5}):
		return kindCard
	case (len(digits) == 10 || len(digits) == 11) && digits[:2] == "01" && strings.ContainsRune("016789", rune(digits[2])) &&
		strings.Trim(digits, "01") != "" && usual([]int{11}, []int{3, 4, 4}, []int{3, 3, 4}, []int{3, 8}):
		return kindPhone
	case 11 <= len(digits) && len(digits) <= 14 && (len(groups) == 3 || len(groups) == 4) && !startsWithDate(digits) &&
		!slices.Contains(sizes, 1) && hasHyphens(groups):
		close := before + " " + tail(text[:chain[i].start], 20) + head(text[chain[j].end:], 20)
		if containsAny(strings.ToLower(close), accountWords) {
			return kindAccount
		}
	}
	return ""
}

// standsAlone은 이 번호가 "1 2 3 4 …"처럼 같은 기호로 나눈 더 긴 숫자 목록의 일부가 아닌지 확인한다.
func standsAlone(chain []digitGroup, i, j int) bool {
	inside := func(gap string) bool {
		return slices.ContainsFunc(chain[i+1:j+1], func(g digitGroup) bool { return g.gap == gap })
	}
	return (i == 0 || !inside(chain[i].gap)) && (j+1 == len(chain) || !inside(chain[j+1].gap))
}

func hasHyphens(groups []digitGroup) bool {
	for _, g := range groups[1:] {
		if !strings.ContainsAny(g.gap, hyphens) {
			return false
		}
	}
	return true
}

func startsWithDate(digits string) bool {
	return datePattern.MatchString(digits[:4] + "-" + digits[4:6] + "-" + digits[6:8])
}
