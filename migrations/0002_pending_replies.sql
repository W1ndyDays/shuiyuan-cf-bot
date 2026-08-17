-- 回帖 POST 因水源限速（429）等可重试失败时，先把已生成的回复草稿落库；
-- 下一轮 Cron 直接重发同一草稿，不再重复调用 AI。
CREATE TABLE pending_replies (
  source_post_id INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL,
  source_raw_hash TEXT NOT NULL,
  reply TEXT NOT NULL,
  created_at TEXT NOT NULL
);
