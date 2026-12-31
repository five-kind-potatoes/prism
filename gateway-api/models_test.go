package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestShowAliases(t *testing.T) {
	all := []string{"prism-fast", "prism-high", "prism-smart"}
	tests := []struct {
		name    string
		allowed []string // 키에 허용된 별칭
		all     []string
		want    []string
	}{
		{"제한 없는 키", nil, all, []string{"prism-auto", "prism-fast", "prism-high", "prism-smart"}},
		{"허용한 별칭만", []string{"prism-high"}, all, []string{"prism-high"}},
		{"자동 선택을 허용하지 않은 키", []string{"prism-fast", "prism-smart"}, all, []string{"prism-fast", "prism-smart"}},
		{"자동 선택까지 허용한 키", []string{"prism-auto", "prism-fast", "prism-smart"}, all, []string{"prism-auto", "prism-fast", "prism-smart"}},
		{"자동 선택에 필요한 별칭이 없음", nil, []string{"prism-fast"}, []string{"prism-fast"}},
		{"등록한 별칭이 없음", nil, nil, []string{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			find := func(context.Context, []byte) (caller, error) { return caller{Aliases: tt.allowed}, nil }
			list := func(context.Context) ([]string, error) { return tt.all, nil }
			r := httptest.NewRequest("GET", "/v1/models", nil)
			r.Header.Set("Authorization", "Bearer key")
			w := httptest.NewRecorder()
			requireKey(find, showAliases(list))(w, r)

			var body struct {
				Object string
				Data   []struct{ ID, Object string }
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			got := []string{}
			for _, m := range body.Data {
				got = append(got, m.ID)
			}
			if w.Code != 200 || body.Object != "list" || !slices.Equal(got, tt.want) {
				t.Errorf("응답 = %d %s, 기대한 별칭 %v", w.Code, w.Body, tt.want)
			}
			if body.Data == nil {
				t.Error("별칭이 없어도 data는 빈 배열이어야 한다")
			}
		})
	}

	t.Run("DB 장애", func(t *testing.T) {
		find := func(context.Context, []byte) (caller, error) { return caller{}, nil }
		list := func(context.Context) ([]string, error) { return nil, errors.New("DB 연결 실패") }
		r := httptest.NewRequest("GET", "/v1/models", nil)
		r.Header.Set("Authorization", "Bearer key")
		w := httptest.NewRecorder()
		requireKey(find, showAliases(list))(w, r)
		if w.Code != 503 || !strings.Contains(w.Body.String(), "models_unavailable") {
			t.Errorf("응답 = %d %s", w.Code, w.Body)
		}
	})

	t.Run("Claude Code 게이트웨이 모델 탐색은 Auto Router(prism-auto)만 반환", func(t *testing.T) {
		find := func(context.Context, []byte) (caller, error) { return caller{}, nil }
		infos := func(context.Context) ([]aliasInfo, error) {
			return []aliasInfo{
				{Alias: "prism-local", Provider: "local"},
				{Alias: "prism-claude-sonnet", Provider: "anthropic"},
				{Alias: "prism-gemini", Provider: "gemini"},
			}, nil
		}
		r := httptest.NewRequest("GET", "/v1/models", nil)
		r.Header.Set("Authorization", "Bearer key")
		r.Header.Set("User-Agent", "claude-cli/2.1.332")
		w := httptest.NewRecorder()
		requireKey(find, showAliasesWithProviders(nil, infos))(w, r)

		var body struct {
			Data []struct {
				ID          string `json:"id"`
				Type        string `json:"type"`
				DisplayName string `json:"display_name"`
			} `json:"data"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if w.Code != 200 || len(body.Data) != 1 || body.Data[0].ID != "prism-auto" || body.Data[0].Type != "model" {
			t.Fatalf("Claude 탐색 응답 = %d %s", w.Code, w.Body.String())
		}
	})

	t.Run("prism-auto가 없는 제한 키는 허용된 별칭을 반환", func(t *testing.T) {
		find := func(context.Context, []byte) (caller, error) {
			return caller{Aliases: []string{"prism-claude-sonnet"}}, nil
		}
		infos := func(context.Context) ([]aliasInfo, error) {
			return []aliasInfo{
				{Alias: "prism-local", Provider: "local"},
				{Alias: "prism-claude-sonnet", Provider: "anthropic"},
			}, nil
		}
		r := httptest.NewRequest("GET", "/v1/models?provider=anthropic", nil)
		r.Header.Set("Authorization", "Bearer key")
		w := httptest.NewRecorder()
		requireKey(find, showAliasesWithProviders(nil, infos))(w, r)

		var body struct {
			Data []struct{ ID string } `json:"data"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if w.Code != 200 || len(body.Data) != 1 || body.Data[0].ID != "prism-claude-sonnet" {
			t.Fatalf("제한 키 탐색 응답 = %d %s", w.Code, w.Body.String())
		}
	})
}
