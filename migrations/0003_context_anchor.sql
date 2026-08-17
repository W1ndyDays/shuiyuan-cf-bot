-- 前缀缓存锚点：冻结的上下文前缀起始 conversations.id（按用户保存）。
-- 详见 memory.ts loadConversationContext 的冻结前缀 + 追加策略。
ALTER TABLE users ADD COLUMN context_anchor_id INTEGER;
