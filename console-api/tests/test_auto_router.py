from app.auto_router import choose

ANSWER = {"alias": "prism-smart", "learned_alias": "prism-fast", "reason": "x"}


def test_follows_learned_router_only_when_turned_on():
    assert choose(ANSWER, True).alias == "prism-fast"
    assert choose(ANSWER, False).alias == "prism-smart"


def test_rules_come_before_learned_router():
    assert choose({**ANSWER, "reason": "tool_use"}, True).alias == "prism-smart"
