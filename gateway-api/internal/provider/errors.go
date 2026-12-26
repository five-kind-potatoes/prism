package provider

import "fmt"

// Kind는 AI 회사 오류를 하나로 맞춘 이름이다. 요청 기록과 화면도 이 이름을 쓴다.
// type Kind string은 "글자인데 오류 이름으로만 쓰는 글자"라는 뜻이다. 엉뚱한 글자와 섞이는 것을 막는다.
type Kind string

// const는 바뀌지 않는 값이다. 왼쪽이 코드에서 쓰는 이름, 오른쪽 따옴표 안이 실제로 기록되는 값이다.
const (
	KindBadKey      Kind = "bad_key"          // 키가 틀림
	KindNoAccess    Kind = "no_access"        // 그 모델을 쓸 권한이 없거나 모델이 없음
	KindNoCredit    Kind = "no_credit"        // AI 회사에 낸 돈이나 한도를 다 씀
	KindRateLimited Kind = "rate_limited"     // 요청이 몰림
	KindBadRequest  Kind = "bad_request"      // 형식이 맞지 않음
	KindServer      Kind = "provider_error"   // AI 회사 서버 오류나 연결 실패
	KindTimeout     Kind = "provider_timeout" // 응답 없음
	KindInterrupted Kind = "interrupted"      // 답변 도중 끊김
	KindCanceled    Kind = "canceled"         // 요청한 쪽이 멈춤
)

// Error는 AI 회사를 부르다 난 오류다. Detail은 로그용이며 직원에게 그대로 보여주지 않는다.
type Error struct {
	Kind     Kind
	Provider string
	Status   int  // AI 회사가 준 HTTP 상태. 없으면 0
	Started  bool // 답변이 한 글자라도 나간 뒤인지
	Detail   string
}

// Error라는 메서드가 있으면 Go가 이 자료를 "오류"로 인정한다. 로그에는 여기서 만든 문장이 찍힌다.
// Sprintf는 %s 자리에 글자, %d 자리에 숫자를 차례로 끼워 넣는다.
func (e *Error) Error() string {
	return fmt.Sprintf("%s: %s (HTTP %d): %s", e.Provider, e.Kind, e.Status, e.Detail)
}

// CanFallback은 예비 모델로 다시 불러도 되는지 알려준다.
// 응답 없음, 서버 오류, 요청 몰림일 때만 되고 답변이 나가기 시작했으면 안 된다.
func (e *Error) CanFallback() bool {
	// 이미 답변이 나가기 시작했으면 바꾸지 않는다. 앞부분과 뒷부분이 서로 다른 모델의 답이 되기 때문이다.
	if e.Started {
		return false
	}
	// switch는 값에 따라 갈라지는 갈림길이다. 아래 넷 중 하나이면 다시 불러도 된다(true).
	switch e.Kind {
	case KindTimeout, KindServer, KindRateLimited, KindInterrupted:
		return true
	}
	// 나머지(틀린 키, 형식 오류 등)는 사람이 고쳐야 할 문제라서 자동으로 넘기지 않는다.
	return false
}
