import os

import psycopg
import pytest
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


@pytest.fixture
def set_rules():
    """전사 정책의 예산·조직 수정을 바꾸고, 끝나면 처음 값인 고정으로 돌린다."""
    from app.db import connect

    def change(**rules):
        with connect() as conn:
            conn.execute(
                "UPDATE company_policy SET can_edit_budget = %s, can_edit_org = %s,"
                " budget_move = %s, org_move = %s",
                [
                    rules.get("can_edit_budget", False),
                    rules.get("can_edit_org", False),
                    rules.get("budget_move", "none"),
                    rules.get("org_move", "none"),
                ],
            )

    yield change
    change()


@pytest.fixture
def free_edits(set_rules):
    """예산과 위 조직을 손으로 정하는 시험"""
    set_rules(can_edit_budget=True, can_edit_org=True)
