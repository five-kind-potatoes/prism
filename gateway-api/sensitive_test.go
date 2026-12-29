package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// 이메일과 번호는 모두 지어낸 것이다.
func TestFindSensitive(t *testing.T) {
	tests := []struct{ name, text, want string }{
		{"이메일", "hong@example.com에게 답장", "이메일 hong@example.com"},
		{"앞뒤에 붙은 글", "메일은hong.gil+a@mail.example.co.kr입니다.", "이메일 hong.gil+a@mail.example.co.kr"},
		{"문장 끝", "<hong@example.com>, kim@example.com.", "이메일 hong@example.com|이메일 kim@example.com"},
		{"전화번호로 된 이메일", "01012345678@example.com 010-1234-5678", "이메일 01012345678@example.com|전화번호 010-1234-5678"},
		{"주민등록번호로 된 이메일은 차단", "9001011234567@example.com", "주민등록번호 9001011234567"},
		{"키와 이메일", fakeKey("sk-", 48) + " hong@example.com", "API 키 " + fakeKey("sk-", 48) + "|이메일 hong@example.com"},
		{"이메일이 아님", "@channel, a@b, lodash@4.17.21, @Override, hong@ example.com", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got []string
			for _, n := range findSensitive(tt.text, "") {
				got = append(got, n.Kind+" "+tt.text[n.Start:n.End])
			}
			if strings.Join(got, "|") != tt.want {
				t.Errorf("결과 = %q, 기대값 %q", got, tt.want)
			}
		})
	}
}

func TestMaskEmail(t *testing.T) {
	req, m, err := maskBody(t, userSays("hong@example.com, kim@example.com, hong@example.com, 010-1234-5678"))
	if err != nil || !strings.Contains(string(req.fields["messages"]), `"[이메일_1], [이메일_2], [이메일_1], [전화번호_1]"`) || m.Counts[kindEmail] != 2 {
		t.Fatalf("오류 = %v, 요청 = %s, 개수 = %v", err, req.fields["messages"], m.Counts)
	}
	out, held := m.restore("받는 사람: [이메일_1] [이메", false)
	if out != "받는 사람: hong@example.com " || held != "[이메" {
		t.Errorf("보낸 글 = %q, 보관 = %q", out, held)
	}
	body := strings.Replace(userSays("안녕"), `{`, `{"prism":{"user":"hong@example.com"},`, 1)
	if _, _, err := maskBody(t, body); !errors.Is(err, errNumberInLabel) {
		t.Errorf("직원 ID에 든 이메일: 오류 = %v", err)
	}
}

func TestFindSensitiveIsFast(t *testing.T) {
	for _, piece := range []string{"aaaaaaaaaa", "a@", "a@b.", "a@b.co ", "a@b.co 010-1234-5678 "} {
		text := strings.Repeat(piece, 1<<20/len(piece))
		start := time.Now()
		findSensitive(text, "")
		if took := time.Since(start); took > 3*time.Second {
			t.Errorf("%q 1MB를 검사하는 데 %v 걸렸다", piece, took)
		}
	}
}
