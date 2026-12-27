-- 관리자가 욕설 의심 메시지를 검토한 결과
CREATE TYPE "ChatMessageReviewDecision" AS ENUM ('RESTORED', 'KEPT');

ALTER TABLE "chat_message_raw_logs"
  ADD COLUMN "review_decision" "ChatMessageReviewDecision",
  ADD COLUMN "reviewed_at" TIMESTAMP(3),
  ADD COLUMN "reviewed_by" INTEGER;

ALTER TABLE "chat_message_raw_logs"
  ADD CONSTRAINT "chat_message_raw_logs_reviewed_by_fkey"
  FOREIGN KEY ("reviewed_by") REFERENCES "admin_users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
