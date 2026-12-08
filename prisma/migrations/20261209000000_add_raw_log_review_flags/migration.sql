-- 회색 구간(욕설 의심) 메시지를 관리자 검토 대상으로 분류하기 위한 컬럼
ALTER TABLE "chat_message_raw_logs"
  ADD COLUMN "filter_reason_codes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "needs_review" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "chat_message_raw_logs_needs_review_created_at_idx"
  ON "chat_message_raw_logs"("needs_review", "created_at");
