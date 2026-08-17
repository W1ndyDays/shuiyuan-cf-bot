-- Image reply drafts: keeps the Discourse upload short_url alongside the caption
-- so a retryable POST failure re-posts the already-uploaded image instead of
-- generating (and rate-limiting) a new one. NULL for ordinary text drafts.
ALTER TABLE pending_replies ADD COLUMN image_short_url TEXT;
