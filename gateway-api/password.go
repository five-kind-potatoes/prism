package main

import (
	"regexp"
	"strings"
)

const kindPassword = "비밀번호"

// 비밀번호는 정해진 모양이 없어서 바로 앞에 적힌 말을 보고 찾는다.
// 영문 pw와 pwd는 다른 단어의 끝일 때가 많아 앞에 영문자가 없을 때만 본다.
const passwordWord = `(?:비밀 ?번호|비번|패스워드|암호|passwords?|passwd|passphrase|\bpwd|\bpw|_pwd|_pw)`

var (
	// "비밀번호: abcd1234", "DB_PASSWORD=abcd1234", "\"password\": \"abcd1234\""
	passwordAfterSign = regexp.MustCompile(`(?i)` + passwordWord + `[\\"'` + "`" + `*]{0,4}[ \t]*[:=：][ \t]*(?:(\\?["'` + "`" + `])([^"'` + "`" + `\s\\]+)|([!-~]+))`)
	// "비밀번호는 abcd1234입니다", "비번 abcd1234", "password is abcd1234"
	passwordInSentence = regexp.MustCompile(`(?i)` + passwordWord + `(?:는|은|이|가)?(?:[ \t]+is)?[ \t]+([!-~]+)`)

	sentenceEnd = regexp.MustCompile(`^(?:[ \t]*(?:입니다|이에요|예요|이야|야|임|이고|고|인데|이다|이며|[.,!?)\r\n]|$)|(?:으)?로[ \t]*(?:로그인|접속|들어))`)
	// "8자 이상", "2026년"처럼 숫자 뒤에 단위가 오면 비밀번호가 아니다
	numberUnit = regexp.MustCompile(`^[ \t]*(?:자|글자|개|일|년|월|번|회|분|초|시간|명|원|단계|~|-)`)
	onlyNumber = regexp.MustCompile(`^[0-9.,~-]+$`)
	dateShape  = regexp.MustCompile(`^(?:19|20)[0-9]{2}[-./][0-9]{1,2}[-./][0-9]{1,2}`)
	// os.environ["PW1"], get_pw(1), user.password2, ${PW1}, /home/user1처럼 값이 아니라 코드나 경로인 것
	codeShape = regexp.MustCompile(`^(?:[=<>({\[/~%]|\$[A-Z_{(]|[A-Za-z]:\\|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*[(\[]|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+[,;)]*$)`)
	// 비밀번호를 저장하는 방식의 이름
	hashName = regexp.MustCompile(`(?i)^(?:sha-?[0-9]+(?:-[0-9]+)?|md5|argon2(?:id?|d)?|pbkdf2|aes-?[0-9]*|base64|utf-?8|oauth2|scrypt|bcrypt)$`)
)

// findPasswords는 "비밀번호 규칙 알려줘"처럼 값이 없는 글은 찾지 않는다.
// 영문자로만 된 값은 "password: string" 같은 설명과 구분할 수 없어, 숫자나 기호가 있어야 비밀번호로 본다.
func findPasswords(text string) []foundNumber {
	var found []foundNumber
	add := func(start, end int, isQuoted bool) {
		value := text[start:end]
		if !isQuoted {
			value = strings.TrimRight(value, `.,;)}]"'`+"`")
			end = start + len(value)
		}
		if looksLikePassword(value, text[end:], isQuoted) {
			found = addApart(found, []foundNumber{{Kind: kindPassword, Start: start, End: end}})
		}
	}
	for _, at := range passwordAfterSign.FindAllStringSubmatchIndex(text, -1) {
		if at[4] >= 0 {
			add(at[4], at[5], true)
		} else {
			add(at[6], at[7], false)
		}
	}
	for _, at := range passwordInSentence.FindAllStringSubmatchIndex(text, -1) {
		end := at[2] + len(strings.TrimRight(text[at[2]:at[3]], ".,!?)"))
		if sentenceEnd.MatchString(text[end:]) {
			add(at[2], at[3], false)
		}
	}
	return found
}

func looksLikePassword(value, after string, isQuoted bool) bool {
	if len(value) < 4 || !strings.ContainsAny(value, "0123456789!@#$%^&*") || strings.Trim(value, "*xX.-_") == "" ||
		hashName.MatchString(value) || dateShape.MatchString(value) {
		return false
	}
	if onlyNumber.MatchString(value) && numberUnit.MatchString(after) {
		return false
	}
	if isQuoted {
		return !strings.HasPrefix(value, "${") && !strings.HasPrefix(value, "{{")
	}
	return !codeShape.MatchString(value)
}
