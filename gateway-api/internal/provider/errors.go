package provider

import "fmt"

// Kind는 AI 회사 오류를 하나로 맞춘 이름이다. 요청 기록과 화면도 이 이름을 쓴다.
type Kind string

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

func (e *Error) Error() string {
	return fmt.Sprintf("%s: %s (HTTP %d): %s", e.Provider, e.Kind, e.Status, e.Detail)
}

// CanFallback은 예비 모델로 다시 불러도 되는지 알려준다.
// 응답 없음, 서버 오류, 요청 몰림일 때만 되고 답변이 나가기 시작했으면 안 된다.
func (e *Error) CanFallback() bool {
	if e.Started {
		return false
	}
	switch e.Kind {
	case KindTimeout, KindServer, KindRateLimited, KindInterrupted:
		return true
	}
	return false
}
