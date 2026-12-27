-- 같은 전송 요청을 다시 보내도 메시지가 한 번만 저장되게 하는 중복 방지 키.
-- 키 없이 보낸 기존 메시지는 NULL이라 유니크 제약에 걸리지 않는다.
ALTER TABLE "chat_messages" ADD COLUMN "idempotency_key" UUID;

CREATE UNIQUE INDEX "chat_messages_room_id_sender_id_idempotency_key_key"
  ON "chat_messages"("room_id", "sender_id", "idempotency_key");
