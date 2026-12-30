import base64
import hashlib
import hmac
import secrets
import threading

# 해시 하나에 메모리 32MB와 0.1초쯤 든다. DB가 새어 나가도 비밀번호를 맞혀 보기 어렵다
N, R, P = 2**15, 8, 3

# 로그인이 몰려도 메모리를 다 쓰지 않게 한 번에 네 개만 계산한다
_slots = threading.Semaphore(4)


def _scrypt(password: str, salt: bytes, n: int, r: int, p: int) -> bytes:
    with _slots:
        return hashlib.scrypt(
            password.encode(), salt=salt, n=n, r=r, p=p, maxmem=2**26, dklen=32
        )


def hash_password(password: str) -> str:
    """저장할 해시를 만든다. 나중에 세기를 바꿀 수 있게 계산 값도 함께 적는다."""
    salt = secrets.token_bytes(16)
    parts = (salt, _scrypt(password, salt, N, R, P))
    return "$".join(
        [
            "scrypt",
            str(N),
            str(R),
            str(P),
            *(base64.b64encode(x).decode() for x in parts),
        ]
    )


def check_password(password: str, saved: str) -> bool:
    _, n, r, p, salt, digest = saved.split("$")
    found = _scrypt(password, base64.b64decode(salt), int(n), int(r), int(p))
    return hmac.compare_digest(found, base64.b64decode(digest))


def new_password() -> str:
    """관리자가 직원에게 전달할 비밀번호를 만든다."""
    return secrets.token_urlsafe(12)
