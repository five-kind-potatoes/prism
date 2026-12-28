package main

import (
	"regexp"
	"slices"
	"strings"
)

const kindKey = "API 키"

// 키는 앞부분과 길이로 찾는다. 길이가 바뀔 수 있는 키는 최소 길이만 본다.
// 앞부분이 정해져 있지 않은 키(AWS 비밀 액세스 키, 비밀번호 등)는 찾지 못한다.
var (
	keyStart   = regexp.MustCompile(`sk-|AKIA|ASIA|gh[pousr]_|github_pat_|AIza|prism-`)
	keyPattern = regexp.MustCompile(`^(?:` +
		`sk-[\w-]{32,}` + // OpenAI, Anthropic
		`|(?:AKIA|ASIA)[A-Z0-9]{16}` + // AWS 액세스 키 ID
		`|gh[pousr]_[\w.-]{36,}|github_pat_\w{40,}` + // GitHub. ghs_는 2026년부터 점이 든 긴 형식도 쓴다
		`|AIza[\w-]{35}` + // Google
		`|prism-[\w-]{43})`) // console-api의 insert_key가 만드는 키
)

// textEscape는 코드에 글자로 적힌 "\n"이나 "\ud654"다. 바로 뒤에 키가 붙을 수 있다.
var textEscape = regexp.MustCompile(`\\(?:[nrt]|u[0-9a-fA-F]{4})$`)

// findKeys는 글에서 API 키를 찾는다. 같은 곳을 다시 훑지 않아야 큰 요청에서도 빠르다.
func findKeys(text string) []foundNumber {
	var found []foundNumber
	for from := 0; from < len(text); {
		at := keyStart.FindStringIndex(text[from:])
		if at == nil {
			break
		}
		start := from + at[0]
		from += at[1]
		// "task-…"의 sk-처럼 단어 중간이면 키가 아니다
		if wordBefore(text, start) != "" && !textEscape.MatchString(text[max(0, start-6):start]) {
			continue
		}
		key := keyPattern.FindString(text[start:])
		end := start + len(key)
		if key == "" || wordAfter(text, end) != "" { // 짧거나, 정해진 길이보다 길다
			continue
		}
		from = end
		// 소문자로만 된 글은 "sk-"로 시작하는 긴 이름일 수 있다
		if strings.ContainsAny(key[4:], "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
			found = append(found, foundNumber{kindKey, start, end})
		}
	}
	return found
}

// findSensitive는 밖으로 보내면 안 되는 번호와 키를 나온 순서대로 돌려준다. 서로 겹치지 않는다.
func findSensitive(text, before string) []foundNumber {
	keys, numbers := findKeys(text), findNumbers(text, before)
	if len(keys) == 0 {
		return numbers
	}
	found := keys
	for _, n := range numbers {
		if !slices.ContainsFunc(keys, func(k foundNumber) bool { return n.Start < k.End && k.Start < n.End }) {
			found = append(found, n)
		}
	}
	slices.SortFunc(found, func(a, b foundNumber) int { return a.Start - b.Start })
	return found
}
