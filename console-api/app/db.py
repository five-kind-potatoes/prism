import os

import psycopg


def connect() -> psycopg.Connection:
    """DB에 연결한다. with 블록이 오류 없이 끝나면 저장하고, 오류가 나면 취소한다."""
    return psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=3)
