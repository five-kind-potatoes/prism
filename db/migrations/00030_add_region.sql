-- +goose Up
ALTER TABLE request_logs ADD COLUMN region TEXT;

-- +goose Down
ALTER TABLE request_logs DROP COLUMN region;
