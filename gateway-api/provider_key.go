package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var errNoProviderKey = errors.New("등록된 공급사 키가 없거나 마스터 키가 설정되지 않음")

// findProviderKey는 공급사 키의 원문을 찾는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type findProviderKey func(ctx context.Context, provider string) (string, error)

// findProviderKeyInDB는 요청마다 DB에서 찾는다. 그래서 키를 바꾸면 다음 요청부터 적용된다.
// box가 nil이면 마스터 키가 없는 것이므로 항상 errNoProviderKey를 돌려준다.
func findProviderKeyInDB(db *pgxpool.Pool, box cipher.AEAD) findProviderKey {
	return func(ctx context.Context, provider string) (string, error) {
		if box == nil {
			return "", errNoProviderKey
		}
		var sealed []byte
		err := db.QueryRow(ctx, `SELECT encrypted_key FROM provider_keys WHERE provider = $1`, provider).Scan(&sealed)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", errNoProviderKey
		}
		if err != nil {
			return "", err
		}
		return openKey(box, provider, sealed)
	}
}

// newBox는 마스터 키(32바이트를 base64로 적은 값)로 암호를 푸는 도구를 만든다.
func newBox(secret string) (cipher.AEAD, error) {
	key, err := base64.StdEncoding.DecodeString(secret)
	if err != nil || len(key) != 32 {
		return nil, errors.New("PROVIDER_KEY_SECRET은 32바이트를 base64로 적은 값이어야 합니다. openssl rand -base64 32로 만드세요")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// openKey는 console-api의 crypto.py가 암호화한 키를 푼다. 앞의 12바이트는 암호화할 때마다 바뀌는 값이다.
// 공급사 이름도 함께 확인하므로, 다른 공급사의 줄로 옮겨 놓은 키는 풀리지 않는다.
func openKey(box cipher.AEAD, provider string, sealed []byte) (string, error) {
	if len(sealed) < box.NonceSize() {
		return "", errors.New("저장된 공급사 키가 너무 짧음")
	}
	nonce, body := sealed[:box.NonceSize()], sealed[box.NonceSize():]
	key, err := box.Open(nil, nonce, body, []byte(provider))
	if err != nil {
		return "", errors.New("공급사 키를 풀 수 없음. 마스터 키가 등록할 때와 다른지 확인하세요")
	}
	return string(key), nil
}

// sealKey는 openKey와 같은 방식(AES-256-GCM + AAD)으로 토큰을 암호화한다.
func sealKey(box cipher.AEAD, aad, plain string) ([]byte, error) {
	if box == nil {
		return nil, errNoProviderKey
	}
	nonce := make([]byte, box.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return box.Seal(nonce, nonce, []byte(plain), []byte(aad)), nil
}
