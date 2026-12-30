package main

import (
	"regexp"
	"slices"
)

const kindEmail = "이메일"

// 도메인은 점과 영문자로 끝나야 한다. 그래서 "@channel"이나 "lodash@4.17.21"은 이메일로 보지 않는다.
var emailPattern = regexp.MustCompile(`[A-Za-z0-9][\w.%+-]*@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}`)

func findEmails(text string) []foundNumber {
	var found []foundNumber
	for _, at := range emailPattern.FindAllStringIndex(text, -1) {
		found = append(found, foundNumber{kindEmail, at[0], at[1]})
	}
	return found
}

// findSensitive는 그대로 내보내면 안 되는 키, 번호, 이메일을 나온 순서대로 돌려준다.
// 서로 겹치면 차단하는 것을 먼저 고르고, 그다음 이메일을 고른다. "01012345678@…"은 전화번호가 아니라 이메일이다.
func findSensitive(text, before string) []foundNumber {
	var blocked, others []foundNumber
	// 기호를 끼운 번호는 보통 모양으로 찾은 번호와 겹치지 않는 것만 더한다
	for _, n := range addApart(findNumbers(text, before), findDisguised(text, before)) {
		if isBlocked(n.Kind) {
			blocked = append(blocked, n)
		} else {
			others = append(others, n)
		}
	}
	found := findKeys(text)
	for _, more := range [][]foundNumber{blocked, findEmails(text), others} {
		found = addApart(found, more)
	}
	return found
}

// addApart는 found와 겹치지 않는 것만 더한다. 두 목록 모두 나온 순서대로여야 한다.
func addApart(found, more []foundNumber) []foundNumber {
	all, i := slices.Clone(found), 0
	for _, n := range more {
		for i < len(found) && found[i].End <= n.Start {
			i++
		}
		if i == len(found) || n.End <= found[i].Start {
			all = append(all, n)
		}
	}
	slices.SortFunc(all, func(a, b foundNumber) int { return a.Start - b.Start })
	return all
}
