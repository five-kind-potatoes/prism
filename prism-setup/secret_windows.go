//go:build windows

package main

import (
	"errors"
	"syscall"
	"unsafe"
)

// Windows의 데이터 보호(DPAPI)로 암호화한다. 같은 PC의 같은 Windows 계정만 풀 수 있어, 파일만 복사해 가면 쓰지 못한다.
var (
	crypt32       = syscall.NewLazyDLL("crypt32.dll")
	protectData   = crypt32.NewProc("CryptProtectData")
	unprotectData = crypt32.NewProc("CryptUnprotectData")
	localFree     = syscall.NewLazyDLL("kernel32.dll").NewProc("LocalFree")
)

const uiForbidden = 0x1 // 암호를 묻는 창을 띄우지 않는다

type dataBlob struct {
	size uint32
	data *byte
}

func protect(plain []byte) ([]byte, error)    { return callDPAPI(protectData, plain) }
func unprotect(sealed []byte) ([]byte, error) { return callDPAPI(unprotectData, sealed) }

func callDPAPI(proc *syscall.LazyProc, in []byte) ([]byte, error) {
	if len(in) == 0 {
		return nil, errors.New("빈 값입니다")
	}
	source := dataBlob{size: uint32(len(in)), data: &in[0]}
	var result dataBlob
	ok, _, err := proc.Call(uintptr(unsafe.Pointer(&source)), 0, 0, 0, 0, uiForbidden, uintptr(unsafe.Pointer(&result)))
	if ok == 0 {
		return nil, err
	}
	defer localFree.Call(uintptr(unsafe.Pointer(result.data)))
	return append([]byte(nil), unsafe.Slice(result.data, result.size)...), nil
}
