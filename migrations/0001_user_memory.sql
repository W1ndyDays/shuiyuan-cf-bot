-- 数字 user_id 是稳定身份；username 仅是可更新的展示字段。
CREATE TABLE users (
  user_id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

-- 每个用户的同名记忆采用覆盖更新语义，并保留最近一次来源帖用于追溯。
CREATE TABLE memories (
  user_id INTEGER NOT NULL,
  memory_key TEXT NOT NULL,
  content TEXT NOT NULL,
  source_post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, memory_key),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

-- source_post_id 唯一，使同一个触发帖即使被重复处理也只保留一条会话。
CREATE TABLE conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  source_post_id INTEGER NOT NULL UNIQUE,
  user_message TEXT NOT NULL,
  assistant_reply TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE INDEX memories_user_updated_idx
  ON memories(user_id, updated_at DESC);

CREATE INDEX conversations_user_created_idx
  ON conversations(user_id, created_at DESC);
