//go:build !windows

package main

// 본인만 읽을 수 있는 파일(0600)에 저장한다. Codex가 자기 로그인을 저장하는 방식과 같다.
func protect(plain []byte) ([]byte, error)    { return plain, nil }
func unprotect(sealed []byte) ([]byte, error) { return sealed, nil }
