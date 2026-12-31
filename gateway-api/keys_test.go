package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// 키는 모두 지어낸 것이다. 저장소의 키 검사에 걸리지 않게 앞부분과 나머지를 나눠 적는다.
func fakeKey(prefix string, length int) string {
	return prefix + strings.Repeat("Ab3dE6gH", length/8+1)[:length]
}

func TestFindKeys(t *testing.T) {
	aws := "AKIA" + "ABCDEFGH23456723"
	keys := map[string]string{
		"OpenAI 옛 형식":    fakeKey("sk-", 48),
		"OpenAI":         fakeKey("sk-proj-", 60) + "_-" + fakeKey("", 60),
		"Anthropic":      fakeKey("sk-ant-api03-", 95),
		"AWS":            aws,
		"AWS 임시":         "ASIA" + aws[4:],
		"GitHub":         fakeKey("ghp_", 36),
		"GitHub 세분화":     fakeKey("github_pat_", 82),
		"GitHub 앱의 새 형식": fakeKey("ghs_", 12) + "_" + fakeKey("eyJ", 40) + "." + fakeKey("eyJ", 90) + "." + fakeKey("", 80),
		"Google":         fakeKey("AIza", 35),
		"Prism":          fakeKey("prism-", 43),
	}
	for name, key := range keys {
		for _, text := range []string{key, `key = "` + key + `"`, "키는" + key + "입니다", "KEY=" + key + "\n다음", `첫 줄\n` + key, `\ud0a4` + key} {
			found := findKeys(text)
			if len(found) != 1 || text[found[0].Start:found[0].End] != key {
				t.Errorf("%s: %q에서 찾은 것 = %+v", name, text, found)
			}
		}
	}

	for _, text := range []string{
		"sk-learn과 prism-fast", "prism-local-only-key", "sk-xxxxxxxx", "sk-ant-api03-...", "AKIA로 시작하는 키",
		"sk-loading-indicator-wrapper-for-the-main-page", // 긴 CSS 이름
		fakeKey("task-", 48),                             // 단어 중간의 sk-
		aws + "ABCD", fakeKey("AIza", 50),                // 정해진 길이보다 김
		"3f2504e0-4f89-41d3-9a0c-0305e82c3301", "010-1234-5678",
	} {
		if found := findKeys(text); len(found) != 0 {
			t.Errorf("%q를 키로 봤다: %+v", text, found)
		}
	}
}

func TestMaskRequestBlocksKeys(t *testing.T) {
	key := fakeKey("sk-proj-", 60)
	tools := strings.Replace(userSays("안녕"), `{`, `{"tools":[{"function":{"description":"`+key+`"}}],`, 1)
	for name, body := range map[string]string{"질문": userSays(key), "도구 설명": tools} {
		_, m, err := maskBody(t, body)
		var blocked errBlocked
		if !errors.As(err, &blocked) || m.Counts[kindKey] != 1 || !strings.Contains(err.Error(), "API 키 1건이 있어") || strings.Contains(err.Error(), key) {
			t.Errorf("%s: 오류 = %v, 개수 = %v", name, err, m.Counts)
		}
	}
	if _, _, err := maskBody(t, strings.Replace(userSays("안녕"), `{`, `{"prism":{"user":"`+key+`"},`, 1)); !errors.Is(err, errNumberInLabel) {
		t.Errorf("직원 ID에 든 키: 오류 = %v", err)
	}

	// 키 안에 전화번호 모양이 있어도 한 번만 찾고, 다른 번호와 함께 있어도 검사가 멈추지 않는다
	inside := "sk-proj-" + strings.Repeat("Ab3dE6gH", 4) + "-010-1234-5678-" + "Ab3dE6gH"
	_, m, err := maskBody(t, userSays("010-2222-3333 "+inside+" 900101-1234567"))
	if m == nil || m.Counts[kindKey] != 1 || m.Counts[kindPhone] != 1 || m.Counts[kindResident] != 1 {
		t.Errorf("오류 = %v, 결과 = %+v", err, m)
	}
}

func TestFindKeysIsFast(t *testing.T) {
	for _, piece := range []string{"iVBORw0KGgo1234567890AAAA", "sk-", "task-Ab3d", "prism-fast "} {
		text := strings.Repeat(piece, 1<<20/len(piece))
		start := time.Now()
		findKeys(text)
		took := time.Since(start)
		t.Logf("%q 1MB: %v", piece, took)
		if took > 3*time.Second {
			t.Errorf("%q 1MB를 검사하는 데 %v 걸렸다", piece, took)
		}
	}
}
