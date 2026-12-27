import { Router } from 'express';
import * as adminChatController from '../controllers/admin-chat.controller';
import { requireAdmin } from '../middlewares/auth.middleware';
import { validateRequest } from '../middlewares/validate.middleware';
import {
  adminChatDetailQuerySchema,
  adminChatListQuerySchema,
  adminChatMessagesQuerySchema,
  adminChatReviewBodySchema,
  adminChatReviewListQuerySchema,
  adminChatReviewParamsSchema,
  adminChatRoomParamsSchema,
} from '../schemas/admin-chat.schema';

const router = Router();

// 관리자 채팅방 목록 조회 (Swagger: src/docs/admin-chat.swagger.yaml)
router.get(
  '/',
  requireAdmin,
  validateRequest({
    query: adminChatListQuerySchema,
    errorCode: 'ADMIN_INVALID_QUERY_PARAM',
  }),
  adminChatController.getAdminChatList
);

// 욕설 의심 메시지 검토 목록. `/:roomId`보다 먼저 등록해야 상세 조회로 잡히지 않는다
// (Swagger: src/docs/admin-chat.swagger.yaml)
router.get(
  '/reviews',
  requireAdmin,
  validateRequest({
    query: adminChatReviewListQuerySchema,
    errorCode: 'ADMIN_INVALID_QUERY_PARAM',
  }),
  adminChatController.getAdminChatReviews
);

// 욕설 의심 메시지 검토 (Swagger: src/docs/admin-chat.swagger.yaml)
router.patch(
  '/reviews/:messageId',
  requireAdmin,
  validateRequest({
    params: adminChatReviewParamsSchema,
    body: adminChatReviewBodySchema,
    errorCode: 'INVALID_REQUEST',
  }),
  adminChatController.reviewAdminChatMessage
);

// 메시지 이력을 `/:roomId`보다 먼저 등록해 경로가 상세 조회로 잡히지 않게 한다
// (Swagger: src/docs/admin-chat.swagger.yaml)
router.get(
  '/:roomId/messages',
  requireAdmin,
  validateRequest({
    params: adminChatRoomParamsSchema,
    query: adminChatMessagesQuerySchema,
    errorCode: 'ADMIN_INVALID_QUERY_PARAM',
  }),
  adminChatController.getAdminChatMessages
);

// 관리자 채팅방 상세 조회 (Swagger: src/docs/admin-chat.swagger.yaml)
router.get(
  '/:roomId',
  requireAdmin,
  validateRequest({
    params: adminChatRoomParamsSchema,
    query: adminChatDetailQuerySchema,
    errorCode: 'ADMIN_INVALID_QUERY_PARAM',
  }),
  adminChatController.getAdminChatDetail
);

export default router;
