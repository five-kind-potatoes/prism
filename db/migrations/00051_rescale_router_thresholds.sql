-- +goose Up
-- 학습한 라우터를 바꾸면서 점수 범위가 0~1로 달라졌다. 콘솔에서 고른 단계(20·35·65·80%)는 새 기준값으로 옮긴다
UPDATE router_settings SET fast_threshold = CASE fast_threshold
    WHEN 0.0046 THEN 0.7485
    WHEN -0.027 THEN 0.7326
    WHEN -0.078 THEN 0.5633
    WHEN -0.1065 THEN 0.5296
END;

-- +goose Down
UPDATE router_settings SET fast_threshold = CASE fast_threshold
    WHEN 0.7485 THEN 0.0046
    WHEN 0.7326 THEN -0.027
    WHEN 0.5633 THEN -0.078
    WHEN 0.5296 THEN -0.1065
END;
