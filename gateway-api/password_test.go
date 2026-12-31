package main

import (
	"slices"
	"testing"
)

func TestFindPasswords(t *testing.T) {
	for text, want := range map[string][]string{
		"비밀번호: abcd1234!": {"abcd1234!"},
		"비번:1234":         {"1234"},
		"서버 비밀번호 = Prism#2026 이고 아이디는 admin":    {"Prism#2026"},
		"비밀번호는 abcd1234입니다":                     {"abcd1234"},
		"비밀번호는 abcd1234!":                       {"abcd1234!"},
		"비번 qwer1234 야":                         {"qwer1234"},
		"비번 qwer1234로 로그인해 줘":                   {"qwer1234"},
		"제 패스워드는 hello!world 예요. 바꿔야 하나요?":      {"hello!world"},
		"password=hunter22&user=kim":            {"hunter22&user=kim"},
		"DB_PASSWORD=s3cr3t-value\nDB_USER=kim": {"s3cr3t-value"},
		`{"password": "abcd1234", "id": "kim"}`: {"abcd1234"},
		`{\"password\": \"abcd1234\"}`:          {"abcd1234"},
		"My password is hunter22.":              {"hunter22"},
		"dbPassword: 'p@ssword'":                {"p@ssword"},
		"비밀번호: 010-1234-5678":                   {"010-1234-5678"},
		"id: kim / pw: kim1234 / pw: lee1234":   {"kim1234", "lee1234"},

		"비밀번호 규칙 알려줘":                                nil,
		"비밀번호를 잊어버렸어. 어떻게 바꿔?":                       nil,
		"비밀번호: 8자 이상, 영문과 숫자 포함":                     nil,
		"비밀번호는 1000자까지 됩니다":                          nil,
		"비밀번호: 1234자리":                               nil,
		"비밀번호는 2026년부터 90일마다 바꿔야 해":                  nil,
		"비밀번호 변경일: 2026-12-30":                       nil,
		"비밀번호: 2026-12-30에 바꿈":                       nil,
		"비밀번호는 SHA256으로 저장해도 돼?":                     nil,
		"비밀번호 SHA256":                                nil,
		"비밀번호: ********":                             nil,
		"암호화 방식: AES-256":                            nil,
		"password: string;":                          nil,
		"password: required":                         nil,
		`password = os.environ["DB_PW1"]`:            nil,
		"password=args.password2,":                   nil,
		"password = hash_v2(raw)":                    nil,
		"password: ${DB_PASSWORD1}":                  nil,
		`password: "${DB_PASSWORD1}"`:                nil,
		"PASSWORD=$DB_PASSWORD1":                     nil,
		"if password == input1 {":                    nil,
		"PWD=/home/user1/prism":                      nil,
		"password_min_length = 12345":                nil,
		"How do I reset my password in Windows 2025": nil,
		"파일 이름은 password1234.txt":                    nil,
	} {
		var got []string
		for _, n := range findPasswords(text) {
			got = append(got, text[n.Start:n.End])
		}
		if !slices.Equal(got, want) {
			t.Errorf("%q: %q, 원하는 값 %q", text, got, want)
		}
	}
}
