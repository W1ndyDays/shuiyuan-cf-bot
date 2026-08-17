-- Search reply drafts: keeps the topic references (JSON array of
-- {"topicId": <number>, "title": "<string>"}) alongside the report text so a
-- retryable POST failure re-posts the same report and links without re-running
-- the search pipeline (LLM calls and forum GETs). NULL for non-search drafts.
ALTER TABLE pending_replies ADD COLUMN search_refs TEXT;
