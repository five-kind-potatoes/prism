package main

import (
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// minSimilarity는 저장한 질문과 이만큼 비슷해야 같은 질문으로 볼 수 있다는 기준이다.
// 임베딩만으로는 나눌 수 없어(0.98이 넘는데 뜻이 반대인 질문도 있다) sameQuestion도 함께 통과해야 한다.
const minSimilarity = 0.88

// 임베딩은 앞의 256토큰만 읽는다. 긴 질문은 뒷부분이 달라도 같은 질문으로 보이므로 캐시를 쓰지 않는다
const maxCacheQuestion = 200

var (
	// 사람마다 답이 다른 질문. "기간 내 신청"도 걸리지만, 캐시를 쓰지 않을 뿐이라 괜찮다
	personalPattern = regexp.MustCompile(`(?i)(^|[^가-힣])(제|내|저|나|저희|본인)(가|는|의|도|를|한테|에게|꺼|거)?([^가-힣]|$)|(^|[^가-힣])(제가|저는|저의|나는|나의|내가)|남은|남았|잔여|\b(my|mine|me|i)\b`)
	// 물어보는 때마다 답이 다른 질문
	timePattern = regexp.MustCompile(`(?i)오늘|내일|어제|모레|그제|지금|현재|방금|최근|최신|요즘|아까|이번|지난|다음\s*(주|달|분기|해|번)|올해|작년|내년|금일|금주|금월|금년|당월|전월|실시간|날씨|주가|환율|몇\s*시(야|예|에|인|지|\?|$)|\b(today|tomorrow|yesterday|now|current|currently|latest|recent|this (week|month|year))\b`)

	numberPattern = regexp.MustCompile(`[0-9]+(?:[.,:][0-9]+)*`)
	latinPattern  = regexp.MustCompile(`[a-z]+`)
	// 뜻을 뒤집는 말
	negativePattern = regexp.MustCompile(`않|없|못|말고|말아|아니|아닌|불가|금지|제외|빼고|(^|\s)안\s`)
)

// fillerPattern은 묻는 말투일 뿐이라 달라도 같은 질문인 말이다. "누가", "언제", "얼마"처럼 답을 바꾸는 말은 넣지 않는다.
var fillerPattern = regexp.MustCompile(`^(알려|설명|궁금|어떻|어떤|뭐|뭔|무엇|무슨|있|싶|부탁|주세|줘|주나|주실|드리|하[는나면고려기죠]|한다|할($|까|게|지)|합니|해($|요|줘|주|야|도|서)|했|되[나는면고어었]|돼|된|될|됩|대해|대한|관련|방법|법$|사용$|쓰|쓸|써|수$|좀$|건$|것|게$|걸$|때$|경우|안$|못|않|없|아니|이란|인가|이에|혹시|그냥|사내$|우리$|[은는이가을를에의도만과와로]$)`)

var (
	wordPattern = regexp.MustCompile(`[가-힣]+|[a-z0-9]+`)
	// "신청하나요", "지급되는"에서 뒤의 활용을 뗀다. 앞에 두 글자가 있어야 "해외", "하루"가 남는다
	verbPattern = regexp.MustCompile(`^([가-힣]{2,}?)(?:하|한|할|합|해|했|되|된|될|됩|돼|됐|시키|시켜|드리).*$`)
	// 조사와 어미. "휴가"나 "제도"가 깨지지 않게, 대부분은 앞에 두 글자가 있을 때만 뗀다
	particlePattern = regexp.MustCompile(`^(?:([가-힣]+?)(?:나요|는지|은|는|을|를)|([가-힣]{2,}?)(?:에서는|에서|으로|까지|부터|에게|한테|이랑|처럼|마다|인가요|인가|이에요|예요|인지|이란|에는|어요|아요|이|가|에|의|도|만|과|와|로|랑|란|요|야))$`)
)

// looseWords는 자리가 바뀌어도 뜻이 같은 낱말이다.
var looseWords = []string{"기준", "절차", "기한", "일정", "조건", "대상", "양식"}

// coreWords는 질문에서 무엇을 묻는지 정하는 낱말만 남긴다.
func coreWords(question string) []string {
	var words []string
	for _, word := range wordPattern.FindAllString(question, -1) {
		if fillerPattern.MatchString(word) {
			continue
		}
		for _, p := range []*regexp.Regexp{verbPattern, particlePattern} {
			if m := p.FindStringSubmatch(word); m != nil {
				word = strings.Join(m[1:], "")
			}
		}
		if word == "누가" {
			word = "누구"
		}
		if !fillerPattern.MatchString(word) {
			words = append(words, word)
		}
	}
	return words
}

// covers는 words가 question에 같은 순서로 모두 있는지 확인한다. 띄어쓰기가 달라도 찾는다.
// 순서까지 보는 것은 "엑셀을 PDF로"와 "PDF를 엑셀로"처럼 낱말이 같아도 방향이 다른 질문이 있기 때문이다.
func covers(question string, words []string) bool {
	joined := strings.ReplaceAll(strings.Join(strings.Fields(question), ""), "누가", "누구")
	rest := joined
	for _, word := range words {
		if slices.Contains(looseWords, word) { // "지급 기준"과 "어떤 기준으로 지급"은 같은 말이다
			if !strings.Contains(joined, word) {
				return false
			}
			continue
		}
		at := strings.Index(rest, word)
		if at < 0 {
			return false
		}
		rest = rest[at+len(word):]
	}
	return true
}

// answersAlike는 누가 언제 물어도 답이 같을 질문인지 확인한다.
func answersAlike(question string) bool {
	n := utf8.RuneCountInString(question)
	return n >= 2 && n <= maxCacheQuestion && !strings.Contains(question, "```") &&
		!personalPattern.MatchString(question) && !timePattern.MatchString(question)
}

// sameQuestion은 임베딩이 잘 구분하지 못하는 차이를 확인한다.
// "노트북 신청"과 "모니터 신청"처럼 한 낱말만 다른 질문도 임베딩으로는 매우 비슷하게 나온다.
// 그래서 숫자, 영문 이름, 부정하는 말, 핵심 낱말이 모두 같아야 한다. 뜻이 같은데 놓치는 것은 괜찮고, 틀린 답을 보내면 안 된다.
func sameQuestion(a, b string) bool {
	if a, b = strings.ToLower(a), strings.ToLower(b); a == b {
		return true
	}
	numbers := func(s string) []string { return numberPattern.FindAllString(s, -1) }
	latin := func(s string) []string {
		words := latinPattern.FindAllString(s, -1)
		slices.Sort(words)
		return slices.Compact(words)
	}
	return slices.Equal(numbers(a), numbers(b)) && slices.Equal(latin(a), latin(b)) &&
		negativePattern.MatchString(a) == negativePattern.MatchString(b) &&
		covers(b, coreWords(a)) && covers(a, coreWords(b))
}
