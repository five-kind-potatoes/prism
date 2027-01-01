import os

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo


def use_own_db(worker: str) -> None:
    """동시에 도는 테스트가 서로의 데이터를 바꾸지 않게, 프로세스마다 테스트 DB를 복사해 쓴다."""
    url = os.environ["DATABASE_URL"]
    original = conninfo_to_dict(url)["dbname"]
    copied = f"{original}_{worker}"
    with psycopg.connect(
        make_conninfo(url, dbname="postgres"), autocommit=True
    ) as conn:
        conn.execute(
            sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(
                sql.Identifier(copied)
            )
        )
        conn.execute(
            sql.SQL("CREATE DATABASE {} TEMPLATE {}").format(
                sql.Identifier(copied), sql.Identifier(original)
            )
        )
    os.environ["DATABASE_URL"] = make_conninfo(url, dbname=copied)


# pytest -n 4로 실행하면 프로세스마다 gw0, gw1, ... 이름이 붙는다. -n 없이 실행하면 원래 DB를 그대로 쓴다
if worker := os.environ.get("PYTEST_XDIST_WORKER"):
    use_own_db(worker)
