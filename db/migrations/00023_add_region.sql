-- +goose Up
ALTER TABLE request_logs ADD COLUMN region TEXT NOT NULL;

-- +goose Down
ALTER TABLE request_logs DROP COLUMN region;
