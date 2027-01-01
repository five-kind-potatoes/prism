package main

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// 말투만 다른 질문을 찾는다. 예: "연차는 어떻게 신청해?"와 "연차 신청 방법 좀 알려 주세요".
//
// 문장이 얼마나 비슷한지 점수로 재는 방법(임베딩)은 쓰지 않는다. multilingual-e5-small-ko-v2로 재 보니 뜻이 반대인 "쓸 수 있어요/없어요"가 0.93,
// 뜻이 같은 "연차 신청 방법/휴가 쓰려면"이 0.46이라, 어디에 선을 그어도 틀린 답이 나간다.
// 그래서 조사와 말투를 걷어 내고 남은 낱말이 차례까지 똑같을 때만 같은 질문으로 본다. 놓친 질문은 AI가 답하면 되지만, 잘못 고른 답은 되돌릴 수 없다.
// 아래 목록에 말을 더할 때는, 그 말을 빼면 다른 질문과 같아지지 않는지 similar_test.go에 먼저 적어 본다.

// maxSimilarRunes보다 긴 질문은 사정을 길게 적은 글이라 똑같을 때만 다시 쓴다.
const maxSimilarRunes = 80

// politeWords는 뜻에 영향을 주지 않는 말이다. 부정(안, 못), 때, 사람, 수는 넣지 않는다.
var politeWords = setOf(`
	좀 혹시 안녕 안녕하세요 안녕하십니까
	알려줘 알려줘요 알려주세요 알려주십시오 알려줄래 알려줄래요 알려주실래요 알려
	줘 줘요 주세요 주십시오 궁금해 궁금해요 궁금합니다 궁금한데요
	말해줘 말해주세요 가르쳐줘 가르쳐주세요 가르쳐 설명해줘 설명해주세요 부탁해 부탁해요 부탁드려요 부탁드립니다
	감사합니다 고마워요 고맙습니다`)

// sameWords는 뜻이 같은 말을 하나로 모은다.
var sameWords = func() map[string]string {
	same := map[string]string{}
	for word, others := range map[string]string{
		"어떻게": "어떻게 어떡해",
		"방법":  "방법 방법은 방법을 방법이",
		"어디":  "어디 어디서 어디에서 어디에 어디야 어디예요 어디인가요",
		"무엇":  "무엇 무엇인가요 무엇인지 무엇이에요 무엇입니까 뭐야 뭐예요 뭔가요 뭔지",
		"언제":  "언제 언제야 언제예요 언제인가요 언제인지",
		"얼마":  "얼마 얼마야 얼마예요 얼마인가요 얼마인지",
		"누구":  "누구 누구야 누구예요 누구인가요 누구인지",
	} {
		for other := range setOf(others) {
			same[other] = word
		}
	}
	return same
}()

// "어떻게" 뒤에서만 버리는 말이다. "되나요"는 "하면"이나 "해야" 뒤에서만 버린다.
// "연차는 어떻게 되나요"는 신청 방법이 아니라 며칠인지를 묻는 말이기 때문이다.
var (
	howVerbs   = setOf(`해 해요 하나요 하죠 합니까 하는지 할까요 하면 해야 하면돼 하면돼요 하면되나요`)
	howEndings = []string{"하는지", "하나요", "합니까", "할까요", "하죠", "해요", "해"}
	becomes    = setOf(`돼 돼요 되나요 됩니까 되는지 하나요 해 해요 하는지`)
)

var (
	wordMark = regexp.MustCompile(`[\p{L}\p{N}]+(?:[.,:-]\p{N}+)*`)
	minus    = regexp.MustCompile(`(^|[^\p{L}\p{N}])-\p{N}`)
)

func setOf(words string) map[string]bool {
	set := map[string]bool{}
	for _, word := range strings.Fields(words) {
		set[word] = true
	}
	return set
}

// plainQuestion은 질문에서 조사와 말투를 걷어 낸다. 비교하면 안 되는 질문이면 빈 글이다.
func plainQuestion(text string) string {
	if utf8.RuneCountInString(text) > maxSimilarRunes || strings.ContainsFunc(text, isSymbol) || minus.MatchString(text) {
		return ""
	}
	var words []string
	asksHow := false
	before := ""
	for _, word := range wordMark.FindAllString(strings.ToLower(text), -1) {
		last := before
		before = word
		if politeWords[word] {
			continue
		}
		if same, ok := sameWords[word]; ok {
			word, before = same, same
		}
		switch {
		case word == "어떻게":
			asksHow = true
		case howVerbs[word] && last == "어떻게", becomes[word] && asksHow && (last == "하면" || last == "해야"):
			if word == "하면" || word == "해야" {
				continue
			}
			before = "" // 여기서 묻는 말이 끝났다
		default:
			words = append(words, word)
		}
	}
	// "연차 신청 방법"은 어떻게 하는지를 묻는 말이다. "결제 방법 변경"의 방법은 내용이라 그대로 둔다
	if n := len(words); n > 1 && !asksHow && words[n-1] == "방법" {
		words, asksHow = words[:n-1], true
	}
	if len(words) == 0 { // "어떻게 해요?"만으로는 무엇을 묻는지 알 수 없다
		return ""
	}
	for i, word := range words {
		words[i] = cutTail(word, asksHow, i >= len(words)-2)
	}
	if asksHow { // "어떻게"는 어디에 있어도 뜻이 같다
		words = append(words, "어떻게")
	}
	return strings.Join(words, " ")
}

// isSymbol은 식이나 코드에서 뜻을 바꾸는 기호다. 이런 글은 똑같을 때만 다시 쓴다.
func isSymbol(r rune) bool {
	return unicode.IsSymbol(r) || strings.ContainsRune("{}[]<>\\@#&*_/%\"'`", r)
}

// cutTail은 낱말 끝의 조사를 뗀다. "이, 가, 에서, 부터, 까지, 도, 만"은 떼면 뜻이 달라져서 그대로 둔다.
// "을, 를"과 "신청해요"의 "해요" 같은 말끝은 어떻게 하는지를 묻는 문장의 끝에서만 뗀다.
// 그러지 않으면 "팀장을 평가하나요"와 "팀장은 평가하나요"가 같아진다.
func cutTail(word string, asksHow, isLast bool) string {
	tails := []string{"은", "는"}
	if asksHow && isLast {
		tails = append(append(tails, "을", "를"), howEndings...)
	}
	for _, tail := range tails {
		// 두 글자 이상 남을 때만 뗀다. "가을"의 "을"처럼 낱말의 일부인 글자를 떼지 않기 위해서다
		if stem, ok := strings.CutSuffix(word, tail); ok && utf8.RuneCountInString(stem) >= 2 {
			return stem
		}
	}
	return word
}
