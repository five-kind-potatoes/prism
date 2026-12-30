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
		found = append(found, foundNumber{Kind: kindEmail, Start: at[0], End: at[1]})
	}
	return found
}

const (
	kindPassport = "여권번호"
	kindLicense  = "운전면허번호"
)

var (
	passportPattern = pattern{regexp.MustCompile(`[MSRODG][0-9]{3}[0-9A-Z][0-9]{4}`), true}
	licensePattern  = pattern{regexp.MustCompile(`[0-9]{2}-[0-9]{2}-[0-9]{6}-[0-9]{2}`), true}
)

// findBuiltIn은 찾는 방법이 코드에 있는 값을 모두 찾는다. 서로 겹치면 앞의 목록에 있는 것을 고른다.
// "01012345678@…"은 전화번호가 아니라 이메일이고, 운전면허번호는 계좌번호와 모양이 같아 먼저 본다.
func findBuiltIn(text, before string) [][]foundNumber {
	lists := [][]foundNumber{findKeys(text), findEmails(text), findPasswords(text)}
	for kind, p := range map[string]pattern{kindPassport: passportPattern, kindLicense: licensePattern} {
		var found []foundNumber
		for _, at := range p.find(text) {
			found = append(found, foundNumber{Kind: kind, Start: at[0], End: at[1]})
		}
		lists = append(lists, found)
	}
	// 기호를 끼운 번호는 보통 모양으로 찾은 번호와 겹치지 않는 것만 더한다
	return append(lists, addApart(findNumbers(text, before), findDisguised(text, before)))
}

// findSensitive는 그대로 기록하면 안 되는 키, 번호, 이메일을 나온 순서대로 돌려준다. 가드레일 설정과 상관없이 찾는다.
func findSensitive(text, before string) []foundNumber { return defaultGuards.find(text, before, false) }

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
