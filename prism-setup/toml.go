package main

import (
	"fmt"
	"strings"
)

// tomlSection은 [header]부터 다음 섹션 전까지의 원문 줄을 그대로 보관한다.
type tomlSection struct {
	name  string // 대괄호 안쪽 이름 (예: "model_providers.prism", "mcp_servers.github")
	lines []string
}

type tomlDoc struct {
	top      []string
	sections []tomlSection
}

// parseTOML은 기존 주석·공백·MCP 설정 등을 한 글자도 손상시키지 않고 최상위 영역과 섹션 목록으로 나눈다.
func parseTOML(content string) tomlDoc {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	if normalized == "" {
		return tomlDoc{}
	}
	rawLines := strings.Split(strings.TrimSuffix(normalized, "\n"), "\n")

	var doc tomlDoc
	inSection := false
	for _, line := range rawLines {
		if secName, ok := parseSectionHeader(line); ok {
			doc.sections = append(doc.sections, tomlSection{name: secName, lines: []string{line}})
			inSection = true
			continue
		}
		if !inSection {
			doc.top = append(doc.top, line)
		} else {
			last := &doc.sections[len(doc.sections)-1]
			last.lines = append(last.lines, line)
		}
	}
	return doc
}

func parseSectionHeader(line string) (string, bool) {
	trimmed := strings.TrimSpace(line)
	if !strings.HasPrefix(trimmed, "[") {
		return "", false
	}
	// [[array_of_tables]] 도 독립 섹션으로 취급해 앞선 섹션과 섞이지 않게 한다
	if strings.HasPrefix(trimmed, "[[") {
		end := strings.Index(trimmed[2:], "]]")
		if end < 0 {
			return "", false
		}
		return "[[" + strings.TrimSpace(trimmed[2:2+end]) + "]]", true
	}
	end := strings.IndexByte(trimmed[1:], ']')
	if end < 0 {
		return "", false
	}
	return strings.TrimSpace(trimmed[1 : 1+end]), true
}

func isTopKeyLine(line, key string) bool {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" || strings.HasPrefix(trimmed, "#") {
		return false
	}
	lhs, _, ok := strings.Cut(trimmed, "=")
	if !ok {
		return false
	}
	return strings.TrimSpace(lhs) == key
}

func (d *tomlDoc) findTopKey(key string) (string, bool) {
	for _, line := range d.top {
		if isTopKeyLine(line, key) {
			return line, true
		}
	}
	return "", false
}

func (d *tomlDoc) setTopKey(key, newLine string) {
	for i, line := range d.top {
		if isTopKeyLine(line, key) {
			d.top[i] = newLine
			return
		}
	}
	// 최상위 영역의 끝 빈 줄 바로 앞에 삽입해 섹션과의 간격을 유지한다
	insertAt := len(d.top)
	for insertAt > 0 && strings.TrimSpace(d.top[insertAt-1]) == "" {
		insertAt--
	}
	d.top = append(d.top[:insertAt], append([]string{newLine}, d.top[insertAt:]...)...)
}

func (d *tomlDoc) removeTopKey(key string) {
	out := make([]string, 0, len(d.top))
	for _, line := range d.top {
		if isTopKeyLine(line, key) {
			continue
		}
		out = append(out, line)
	}
	d.top = out
}

func (d *tomlDoc) removeTopLineExact(target string) {
	out := make([]string, 0, len(d.top))
	for _, line := range d.top {
		if strings.TrimSpace(line) == target {
			continue
		}
		out = append(out, line)
	}
	d.top = out
}

func (d *tomlDoc) findSection(name string) (string, bool) {
	for _, sec := range d.sections {
		if sec.name == name {
			return strings.Join(sec.lines, "\n"), true
		}
	}
	return "", false
}

func (d *tomlDoc) setSection(name string, sectionLines []string) {
	for i, sec := range d.sections {
		if sec.name == name {
			d.sections[i].lines = sectionLines
			return
		}
	}
	// 앞선 섹션 끝이 빈 줄로 끝나지 않으면 가독성용 빈 줄 하나를 둔다
	if len(d.sections) > 0 {
		prev := &d.sections[len(d.sections)-1]
		if len(prev.lines) > 0 && strings.TrimSpace(prev.lines[len(prev.lines)-1]) != "" {
			prev.lines = append(prev.lines, "")
		}
	} else if len(d.top) > 0 && strings.TrimSpace(d.top[len(d.top)-1]) != "" {
		d.top = append(d.top, "")
	}
	d.sections = append(d.sections, tomlSection{name: name, lines: sectionLines})
}

func (d *tomlDoc) removeSection(name string) {
	out := make([]tomlSection, 0, len(d.sections))
	for _, sec := range d.sections {
		if sec.name == name {
			continue
		}
		out = append(out, sec)
	}
	d.sections = out
}

func (d tomlDoc) render() string {
	var all []string
	all = append(all, d.top...)
	for _, sec := range d.sections {
		all = append(all, sec.lines...)
	}
	// 앞뒤 불필요한 빈 줄 정리
	for len(all) > 0 && strings.TrimSpace(all[0]) == "" {
		all = all[1:]
	}
	for len(all) > 0 && strings.TrimSpace(all[len(all)-1]) == "" {
		all = all[:len(all)-1]
	}
	if len(all) == 0 {
		return ""
	}
	return strings.Join(all, "\n") + "\n"
}

// setPrismProvider는 Codex가 Prism에 연결하는 섹션을 쓴다. 로그인이면 프로그램이 토큰을 받아 오게 한다.
func (d *tomlDoc) setPrismProvider(baseURL string, cred credential) {
	lines := []string{
		"[model_providers.prism]",
		codexPrismMarker,
		`name = "Prism Gateway"`,
		fmt.Sprintf("base_url = %q", baseURL),
		`wire_api = "responses"`,
	}
	d.removeSection("model_providers.prism.auth")
	if cred.program == "" {
		d.setSection("model_providers.prism", append(lines, fmt.Sprintf(`http_headers = { "Authorization" = %q }`, "Bearer "+strings.TrimSpace(cred.key))))
		return
	}
	d.setSection("model_providers.prism", lines)
	d.setSection("model_providers.prism.auth", []string{
		"[model_providers.prism.auth]",
		fmt.Sprintf("command = %q", cred.program),
		fmt.Sprintf(`args = ["token", %q]`, toolCodex),
	})
}

func (d *tomlDoc) removePrismProvider() {
	d.removeSection("model_providers.prism")
	d.removeSection("model_providers.prism.auth")
}
