package main

import (
	"context"
	"errors"
	"testing"
)

func TestWithSettings(t *testing.T) {
	next := func(context.Context, chatRequest) routeDecision {
		return routeDecision{Alias: "prism-smart", Reason: "learned_router", LearnedScore: -0.07}
	}
	low, high := -0.1, 0.0
	for name, c := range map[string]struct {
		s     routerSettings
		err   error
		alias string
	}{
		"기본값":         {routerSettings{IsOn: true}, nil, "prism-smart"},
		"기준을 낮추면 저비용": {routerSettings{IsOn: true, FastThreshold: &low}, nil, "prism-fast"},
		"기준을 높이면 고성능": {routerSettings{IsOn: true, FastThreshold: &high}, nil, "prism-smart"},
		"끄면 고성능":      {routerSettings{IsOn: false, FastThreshold: &low}, nil, "prism-smart"},
		"설정을 못 읽음":    {routerSettings{}, errors.New("db"), "prism-smart"},
	} {
		load := func(context.Context) (routerSettings, error) { return c.s, c.err }
		if d := withSettings(next, load, "prism-fast", "prism-smart")(context.Background(), chatRequest{}); d.Alias != c.alias {
			t.Errorf("%s: %+v", name, d)
		}
	}
}
