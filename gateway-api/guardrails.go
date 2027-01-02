package main

import (
	"cmp"
	"context"
	"fmt"
	"log"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// 찾았을 때 하는 일. DB의 guardrail_members.action과 같고, 앞에 있는 것이 더 엄격하다.
const (
	actBlock = "block" // 요청을 보내지 않는다
	actMask  = "mask"  // 이름표로 바꿔 보낸다
	actLog   = "log"   // 그대로 보내고 개수만 남긴다
)

var actions = []string{actBlock, actMask, actLog}

// rule은 가드레일 안의 검사 항목 하나다.
type rule struct {
	ItemID     int64  // guardrail_items의 번호
	Kind       string // 이름표와 기록에 쓰는 이름
	Action     string
	BuiltIn    bool // 찾는 방법이 코드에 있는 항목
	patterns   []pattern
	skips      *regexp.Regexp           // 찾아도 그냥 두는 값
	people     map[string][]foundNumber // 글마다 모델이 찾은 이름과 주소. 요청마다 새로 붙인다
	exceptions []exception              // 이 항목을 그대로 보내게 승인한 보안 예외. 요청마다 새로 붙인다
}

// pattern은 관리자가 정한 찾을 내용이다. whole이면 더 긴 번호의 일부는 찾지 않는다.
type pattern struct {
	*regexp.Regexp
	whole bool
}

// builtInKinds는 DB의 guardrail_items.built_in과 코드에서 쓰는 이름의 짝이다.
var builtInKinds = map[string]string{
	"rrn": kindResident, "card": kindCard, "key": kindKey, "phone": kindPhone, "email": kindEmail,
	"account": kindAccount, "passport": kindPassport, "license": kindLicense,
	"password": kindPassword, "name": kindName, "address": kindAddress, "confidential": kindConfidential,
}

// loadRules는 지금 적용할 검사 항목을 읽는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type loadRules func(ctx context.Context, who asker) ([]rule, error)

// loadRulesInDB는 요청마다 가드레일과 항목의 버전을 확인한다. 그래서 콘솔에서 저장하면 다음 요청부터 적용된다.
// 바뀌지 않았으면 전에 만든 정규식을 다시 쓴다. 회사 기준은 모두에게 적용하고, 질문한 사람의 팀에 적용되는 정책이 여기에 더한다.
func loadRulesInDB(db *pgxpool.Pool, use guardUse) loadRules {
	var lock sync.Mutex
	type made struct {
		version string
		rules   []rule
	}
	last := map[int64]made{} // 정책의 번호마다 하나씩 둔다. 모든 가드레일을 더하는 정책은 0번을 함께 쓴다
	versionQuery := `
		SELECT COALESCE(` + use.policy() + `, 0),
		       (SELECT version FROM company_policy) || '/' ||
		       COALESCE((SELECT string_agg(id || ':' || version, ',' ORDER BY id) FROM policies), '-') || '/' ||
		       COALESCE((SELECT string_agg(id || ':' || version, ',' ORDER BY id) FROM guardrails), '-') || '/' ||
		       COALESCE((SELECT string_agg(id || ':' || version, ',' ORDER BY id) FROM guardrail_items), '-')`
	return func(ctx context.Context, who asker) ([]rule, error) {
		var policy int64
		var version string
		if err := db.QueryRow(ctx, versionQuery, who.AccountID, who.EmployeeNo, who.TeamID).Scan(&policy, &version); err != nil {
			return nil, err
		}
		lock.Lock()
		found := last[policy]
		lock.Unlock()
		if found.version == version {
			return found.rules, nil
		}
		// 버전과 항목이 어긋나지 않게 같은 시점의 값을 읽는다
		tx, err := db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback(ctx)
		if err := tx.QueryRow(ctx, versionQuery, who.AccountID, who.EmployeeNo, who.TeamID).Scan(&policy, &version); err != nil {
			return nil, err
		}
		rows, _ := tx.Query(ctx, `
			SELECT id, name, COALESCE(built_in, ''), method, find_values, extra_examples, skip_values, action
			FROM guardrail_items
			JOIN (
				-- 한 항목이 여러 가드레일에 있으면 가장 강한 처리를 따른다
				SELECT DISTINCT ON (item_id) item_id, guardrail_id, position, action
				FROM guardrail_members LEFT JOIN company_policy_items company USING (item_id)
				-- 회사 기준에서 따로 정하지 않은 항목은 항상 검사한다
				WHERE company.mode IS NULL OR company.mode = 'team' AND (
				      $1 = 0 OR guardrail_id IN (SELECT guardrail_id FROM policy_guardrails WHERE policy_id = $1 AND is_result = $2))
				ORDER BY item_id, array_position(ARRAY['block', 'mask', 'log'], action), guardrail_id
			) AS member ON member.item_id = guardrail_items.id
			ORDER BY guardrail_id, position, id`, policy, use.isResult)
		items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[guardrailItem])
		if err != nil {
			return nil, err
		}
		var rules []rule
		for _, item := range items {
			r, err := item.rule()
			if err != nil {
				// 항목 하나가 틀렸다고 모든 질문을 멈추지 않는다. 콘솔이 저장할 때 거르므로 드물다
				log.Printf("가드레일 항목을 건너뜀: %s: %v", item.Name, err)
				continue
			}
			if r != nil {
				rules = append(rules, *r)
			}
		}
		lock.Lock()
		last[policy] = made{version, rules}
		lock.Unlock()
		return rules, nil
	}
}

// guardrailItem은 guardrail_items 테이블의 한 줄에 가드레일이 정한 처리를 붙인 것이다.
type guardrailItem struct {
	ID                      int64
	Name, BuiltIn, Method   string
	Values, Examples, Skips []string
	Action                  string
}

// rule은 검사할 수 있는 모양으로 바꾼다. 아직 실행하지 않는 AI 판단은 nil이다.
func (item guardrailItem) rule() (*rule, error) {
	r := &rule{ItemID: item.ID, Kind: item.Name, Action: item.Action}
	if !slices.Contains(actions, item.Action) {
		return nil, fmt.Errorf("모르는 처리: %q", item.Action)
	}
	var err error
	if len(item.Skips) > 0 {
		if r.skips, err = wordsPattern(item.Skips); err != nil {
			return nil, err
		}
	}
	if item.BuiltIn != "" {
		kind, ok := builtInKinds[item.BuiltIn]
		if !ok {
			return nil, fmt.Errorf("모르는 기본 제공 항목: %q", item.BuiltIn)
		}
		r.Kind, r.BuiltIn = kind, true
		if r.patterns, err = shapePatterns(item.Examples); err != nil {
			return nil, err
		}
		return r, nil
	}
	switch item.Method {
	case "shape":
		r.patterns, err = shapePatterns(item.Values)
	case "word":
		var words *regexp.Regexp
		words, err = wordsPattern(item.Values)
		r.patterns = []pattern{{words, false}}
	case "regex":
		for _, value := range item.Values {
			re, err := regexp.Compile(value)
			if err != nil {
				return nil, err
			}
			r.patterns = append(r.patterns, pattern{re, false})
		}
	case "ai":
		return nil, nil
	default:
		return nil, fmt.Errorf("모르는 찾는 방법: %q", item.Method)
	}
	if err != nil {
		return nil, err
	}
	return r, nil
}

// wordsPattern은 대소문자를 가리지 않고, 긴 단어부터 찾는다.
func wordsPattern(words []string) (*regexp.Regexp, error) {
	sorted := slices.SortedFunc(slices.Values(words), func(a, b string) int { return cmp.Compare(len(b), len(a)) })
	for i, word := range sorted {
		sorted[i] = regexp.QuoteMeta(word)
	}
	return regexp.Compile(`(?i)` + strings.Join(sorted, "|"))
}

var shapeParts = regexp.MustCompile(`[0-9]+|[A-Za-z]+|[^0-9A-Za-z]+`)

func shapePatterns(examples []string) ([]pattern, error) {
	var made []pattern
	for _, example := range examples {
		p, err := shapePattern(example)
		if err != nil {
			return nil, err
		}
		made = append(made, p)
	}
	return made, nil
}

// shapePattern은 예시와 모양이 같은 값을 찾는다. 숫자와 영문은 글자 수만 보고, 나머지는 그대로 찾는다.
func shapePattern(example string) (pattern, error) {
	var out strings.Builder
	for _, part := range shapeParts.FindAllString(strings.TrimSpace(example), -1) {
		switch {
		case isDigit(part[0]):
			fmt.Fprintf(&out, "[0-9]{%d}", len(part))
		case isWord(part[0]):
			fmt.Fprintf(&out, "[A-Za-z]{%d}", len(part))
		default:
			out.WriteString(regexp.QuoteMeta(part))
		}
	}
	re, err := regexp.Compile(out.String())
	return pattern{re, true}, err
}

// find는 이 내용이 있는 자리를 앞에서부터 돌려준다.
func (p pattern) find(text string) [][]int {
	if !p.whole {
		return p.FindAllStringIndex(text, -1)
	}
	var found [][]int
	for from := 0; from < len(text); {
		at := p.FindStringIndex(text[from:])
		if at == nil {
			break
		}
		start, end := from+at[0], from+at[1]
		inside := start > 0 && (isWord(text[start-1]) || text[start-1] == '-') ||
			end < len(text) && isWord(text[end]) ||
			end+1 < len(text) && text[end] == '-' && isDigit(text[end+1])
		if inside || end == start {
			from = start + 1
			continue
		}
		found = append(found, []int{start, end})
		from = end
	}
	return found
}

// guards는 요청 하나를 검사하는 데 쓰는 항목들이다.
type guards []rule

// defaultGuards는 가드레일을 저장할 DB가 없을 때와 직원 ID처럼 기록에 남는 값을 검사할 때 쓴다.
var defaultGuards = guards{
	{Kind: kindResident, Action: actBlock, BuiltIn: true}, {Kind: kindCard, Action: actBlock, BuiltIn: true},
	{Kind: kindKey, Action: actBlock, BuiltIn: true}, {Kind: kindPhone, Action: actMask, BuiltIn: true},
	{Kind: kindEmail, Action: actMask, BuiltIn: true}, {Kind: kindAccount, Action: actMask, BuiltIn: true},
}

// find는 걸린 내용을 나온 순서대로 돌려준다. 서로 겹치면 막기, 가리기, 기록만 순으로 고른다.
// isContent가 false면 "role"의 "user"처럼 형식을 이루는 글이라, 관리자가 정한 단어는 찾지 않는다.
func (g guards) find(text, before string, isContent bool) []foundNumber {
	builtIn := findBuiltIn(text, before)
	if isContent {
		for i := range g {
			if g[i].people != nil { // 이름과 주소 항목에 붙은 목록은 같다
				builtIn = append(builtIn, g[i].people[text])
				break
			}
		}
	}
	var found []foundNumber
	for _, action := range actions {
		for _, numbers := range builtIn {
			var mine []foundNumber
			for _, n := range numbers {
				if n.rule = g.builtIn(action, text, n); n.rule != nil {
					mine = append(mine, n)
				}
			}
			found = addApart(found, mine)
		}
		if !isContent {
			continue
		}
		for i := range g {
			r := &g[i]
			if r.Action != action {
				continue
			}
			for _, p := range r.patterns {
				var mine []foundNumber
				for _, at := range p.find(text) {
					n := foundNumber{Kind: r.Kind, Start: at[0], End: at[1], rule: r}
					if n.Start < n.End && !r.skipped(text, n) {
						mine = append(mine, n)
					}
				}
				found = addApart(found, mine)
			}
		}
	}
	return found
}

// builtIn은 찾은 번호를 이 처리로 다루는 기본 제공 항목이다. 없으면 nil이다.
func (g guards) builtIn(action, text string, n foundNumber) *rule {
	for i := range g {
		if r := &g[i]; r.BuiltIn && r.Kind == n.Kind && r.Action == action && !r.skipped(text, n) {
			return r
		}
	}
	return nil
}

// skipped는 찾은 값이 제외할 값 안에 들어 있는지 확인한다. 앞뒤 200바이트만 본다.
func (r *rule) skipped(text string, n foundNumber) bool {
	if r.skips == nil {
		return false
	}
	from := max(0, n.Start-200)
	around := text[from:min(len(text), n.End+200)]
	return slices.ContainsFunc(r.skips.FindAllStringIndex(around, -1), func(at []int) bool {
		return from+at[0] <= n.Start && n.End <= from+at[1]
	})
}
