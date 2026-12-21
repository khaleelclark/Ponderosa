ALTER TABLE chat_deletion_batch_members ADD COLUMN receipt_ownership_token TEXT;

-- Only the unique admitted member could have created this Chat receipt.
UPDATE chat_deletion_batch_members AS member
SET receipt_ownership_token = (
  SELECT receipt.ownership_token FROM conversation_deletion_receipts AS receipt
  WHERE receipt.conversation_id = member.conversation_id
)
WHERE member.refusal IS NULL;
