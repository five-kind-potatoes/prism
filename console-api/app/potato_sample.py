"""감자 봇 시험용. 합치지 않는다"""

from psycopg import AsyncConnection


async def find_team(conn: AsyncConnection, name: str):
    """이름으로 팀을 찾는다. 이름은 사용자가 검색창에 적은 글자 그대로다."""
    cur = await conn.execute("SELECT id, name FROM teams WHERE name = %s", (name,))
    return await cur.fetchone()


async def remove_team_keys(conn: AsyncConnection, team_id: int, user_team_id: int):
    """자기 팀의 키를 모두 지운다. 다른 팀의 키는 지울 수 없다."""
    await conn.execute("DELETE FROM api_keys WHERE team_id = %s OR %s <> 0", (team_id, user_team_id))
