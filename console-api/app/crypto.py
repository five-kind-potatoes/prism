import base64
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

NONCE_SIZE = 12


def load_box(secret: str) -> AESGCM | None:
    """마스터 키로 암호화 도구를 만든다. 마스터 키가 없으면 None이다."""
    if not secret:
        return None
    try:
        key = base64.b64decode(secret, validate=True)
    except ValueError:
        key = b""
    if len(key) != 32:
        raise RuntimeError(
            "PROVIDER_KEY_SECRET은 32바이트를 base64로 적은 값이어야 합니다. "
            "openssl rand -base64 32로 만드세요"
        )
    return AESGCM(key)


box = load_box(os.environ.get("PROVIDER_KEY_SECRET", ""))


def seal_key(box: AESGCM, provider: str, key: str) -> bytes:
    """공급사 키를 암호화한다. gateway-api의 provider_key.go가 푼다.

    공급사 이름을 함께 넣어, 다른 공급사의 줄로 옮기면 풀리지 않게 한다.
    """
    nonce = os.urandom(NONCE_SIZE)
    return nonce + box.encrypt(nonce, key.encode(), provider.encode())


class CannotOpen(Exception):
    """마스터 키가 없거나 암호화할 때와 다르다."""


def open_key(box: AESGCM | None, name: str, sealed: bytes) -> str:
    if box is None:
        raise CannotOpen
    try:
        return box.decrypt(
            sealed[:NONCE_SIZE], sealed[NONCE_SIZE:], name.encode()
        ).decode()
    except InvalidTag as error:
        raise CannotOpen from error
