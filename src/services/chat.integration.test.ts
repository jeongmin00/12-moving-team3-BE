/**
 * 실제 PostgreSQL에 요청을 동시에 보내 확인하는 통합 테스트.
 * TEST_DATABASE_URL이 없으면 건너뛴다(테스트 전용 DB만 지정할 것).
 *
 *   TEST_DATABASE_URL=postgresql://... npm test
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { AuthenticatedUser } from '../middlewares/auth.middleware';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl) {
  process.env.DATABASE_URL = testDatabaseUrl;
  // 외부 임베딩 API를 부르지 않는다.
  process.env.OPENAI_API_KEY = '';
}

const CONCURRENT_REQUESTS = 20;
const ROUNDS = 5;

describe(
  '채팅 통합 테스트 (실제 DB)',
  { skip: testDatabaseUrl ? false : 'TEST_DATABASE_URL 없음' },
  () => {
    let prisma: typeof import('../lib/prisma').prisma;
    let chatRoomService: typeof import('./chat-room.service');
    let chatMessageService: typeof import('./chat-message.service');
    let adminChatService: typeof import('./admin-chat.service');
    let chatRepository: typeof import('../repositories/chat-room.repository');

    before(() => {
      ({ prisma } = require('../lib/prisma'));
      chatRoomService = require('./chat-room.service');
      chatMessageService = require('./chat-message.service');
      adminChatService = require('./admin-chat.service');
      chatRepository = require('../repositories/chat-room.repository');
    });

    after(async () => {
      await prisma.$disconnect();
    });

    const createUser = async (
      userType: 'CUSTOMER' | 'MOVER'
    ): Promise<AuthenticatedUser> => {
      const id = randomUUID();
      await prisma.user.create({
        data: {
          id,
          name: '테스트',
          nickname: `t-${id.slice(0, 20)}`,
          email: `${id}@test.local`,
          userType,
        },
      });
      return { userId: id, userType };
    };

    const createEstimateRequest = (userId: string) =>
      prisma.estimateRequest.create({ data: { userId, status: 'SUBMITTED' } });

    /** 고객과 기사님이 번갈아 같은 채팅방 생성을 동시에 요청한다. */
    const requestRoomConcurrently = async () => {
      const customer = await createUser('CUSTOMER');
      const mover = await createUser('MOVER');
      const request = await createEstimateRequest(customer.userId);

      const results = await Promise.all(
        Array.from({ length: CONCURRENT_REQUESTS }, (_, index) =>
          chatRoomService.createChatRoom(index % 2 === 0 ? customer : mover, {
            roomType: 'GENERAL',
            moverId: mover.userId,
            estimateRequestId: request.id,
          })
        )
      );
      const rooms = await prisma.chatRoom.count({
        where: { estimateRequestId: request.id },
      });
      return { results, rooms };
    };

    describe('채팅방 동시 생성', () => {
      it('같은 견적에 동시에 요청해도 방은 1개만 생긴다', async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const { results, rooms } = await requestRoomConcurrently();

          assert.equal(rooms, 1);
          assert.equal(new Set(results.map((r) => r.data.roomId)).size, 1);
          assert.equal(results.filter((r) => r.status === 201).length, 1);
        }
      });

      it('잠금을 빼면 방이 여러 개 생긴다 (잠금이 필요한 이유)', async () => {
        const mutable = chatRepository as {
          -readonly [
            K in keyof typeof chatRepository
          ]: (typeof chatRepository)[K];
        };
        const original = mutable.findEstimateRequestByIdForUpdate;
        mutable.findEstimateRequestByIdForUpdate = async (id, tx) =>
          tx.estimateRequest.findUniqueOrThrow({
            where: { id },
            select: { id: true, userId: true, status: true },
          });

        try {
          const counts: number[] = [];
          for (let round = 0; round < ROUNDS; round += 1) {
            counts.push((await requestRoomConcurrently()).rooms);
          }
          assert.ok(Math.max(...counts) > 1, `rooms=${counts.join(',')}`);
        } finally {
          mutable.findEstimateRequestByIdForUpdate = original;
        }
      });

      it('같은 나눔 글에 동시에 문의해도 방은 1개만 생긴다', async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const author = await createUser('CUSTOMER');
          const asker = await createUser('CUSTOMER');
          const post = await prisma.post.create({
            data: {
              userId: author.userId,
              category: 'FURNITURE_SHARE',
              title: '책상 나눔',
              content: '가져가실 분',
              isCompleted: false,
            },
          });

          await Promise.all(
            Array.from({ length: CONCURRENT_REQUESTS }, () =>
              chatRoomService.createChatRoom(asker, {
                roomType: 'COMMUNITY',
                moverId: author.userId,
                communityPostId: post.id,
              })
            )
          );

          assert.equal(
            await prisma.chatRoom.count({
              where: { communityPostId: post.id },
            }),
            1
          );
        }
      });
    });

    /** 고객과 기사님이 들어온 채팅방 */
    const createRoom = async () => {
      const customer = await createUser('CUSTOMER');
      const mover = await createUser('MOVER');
      const request = await createEstimateRequest(customer.userId);
      const room = await chatRoomService.createChatRoom(customer, {
        roomType: 'GENERAL',
        moverId: mover.userId,
        estimateRequestId: request.id,
      });
      return { customer, mover, roomId: room.data.roomId };
    };

    describe('메시지 중복 전송 방지', () => {
      const text = (content: string) =>
        ({ messageType: 'TEXT', content }) as const;

      it('같은 키로 다시 보내면 처음 저장한 메시지를 돌려준다', async () => {
        const { customer, roomId } = await createRoom();
        const key = randomUUID();

        const first = await chatMessageService.sendChatMessage(
          customer,
          roomId,
          text('내일 오전 가능할까요'),
          key
        );
        const retried = await chatMessageService.sendChatMessage(
          customer,
          roomId,
          text('내일 오전 가능할까요'),
          key
        );

        assert.equal(retried.messageId, first.messageId);
        assert.equal(await prisma.chatMessage.count({ where: { roomId } }), 1);
      });

      it('같은 키로 동시에 보내도 한 번만 저장한다', async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const { customer, roomId } = await createRoom();
          const key = randomUUID();

          const results = await Promise.all(
            Array.from({ length: CONCURRENT_REQUESTS }, () =>
              chatMessageService.sendChatMessage(
                customer,
                roomId,
                text('짐이 많아요'),
                key
              )
            )
          );

          assert.equal(
            await prisma.chatMessage.count({ where: { roomId } }),
            1
          );
          assert.equal(new Set(results.map((r) => r.messageId)).size, 1);
        }
      });

      it('키가 없거나 다르면 각각 저장하고, 다른 사람의 같은 키와 섞이지 않는다', async () => {
        const { customer, mover, roomId } = await createRoom();
        const key = randomUUID();

        await chatMessageService.sendChatMessage(customer, roomId, text('네'));
        await chatMessageService.sendChatMessage(customer, roomId, text('네'));
        await chatMessageService.sendChatMessage(
          customer,
          roomId,
          text('네'),
          key
        );
        const byMover = await chatMessageService.sendChatMessage(
          mover,
          roomId,
          text('확인했습니다'),
          key
        );

        assert.equal(byMover.senderId, mover.userId);
        assert.equal(await prisma.chatMessage.count({ where: { roomId } }), 4);
      });
    });

    it('after로 놓친 메시지를 빠짐없이 이어 받는다', async () => {
      const { customer, mover, roomId } = await createRoom();
      const ids: number[] = [];
      for (let index = 0; index < 8; index += 1) {
        const sent = await chatMessageService.sendChatMessage(
          customer,
          roomId,
          {
            messageType: 'TEXT',
            content: `메시지 ${index}`,
          }
        );
        ids.push(sent.messageId);
      }

      // 두 번째 메시지까지 받고 연결이 끊긴 상황
      const received: number[] = [];
      let after = ids[1]!;
      for (;;) {
        const page = await chatMessageService.getChatMessages(mover, roomId, {
          after,
          limit: 4,
        });
        const pageIds = page.data.messages.map((m) => m.messageId);
        assert.deepEqual(
          pageIds,
          [...pageIds].sort((a, b) => b - a)
        );
        received.push(...pageIds);
        if (!page.meta.hasNext || page.meta.nextCursor === null) {
          break;
        }
        after = page.meta.nextCursor;
      }

      assert.deepEqual(
        received.sort((a, b) => a - b),
        ids.slice(2)
      );
    });

    describe('욕설 의심 메시지 검토', () => {
      const createAdmin = () =>
        prisma.adminUser.create({
          data: {
            email: `${randomUUID()}@admin.local`,
            passwordHash: 'x',
            name: '관리자',
          },
        });

      const sendSuspected = async (content: string) => {
        const { customer, roomId } = await createRoom();
        const sent = await chatMessageService.sendChatMessage(
          customer,
          roomId,
          {
            messageType: 'TEXT',
            content,
          }
        );
        return { sent, admin: await createAdmin() };
      };

      it('정상으로 판단하면 욕설 가림만 풀고 전화번호는 계속 가린다', async () => {
        const { sent, admin } = await sendSuspected(
          '즉시발송 되나요 010-1234-5678'
        );
        assert.ok(sent.content.includes('*'));

        const result = await adminChatService.reviewAdminChatMessage({
          messageId: sent.messageId,
          adminId: admin.id,
          decision: 'RESTORED',
        });

        assert.equal(result.content, '즉시발송 되나요 [전화번호]');
        const saved = await prisma.chatMessage.findUniqueOrThrow({
          where: { id: sent.messageId },
          include: { rawLog: true },
        });
        assert.equal(saved.content, '즉시발송 되나요 [전화번호]');
        assert.equal(saved.rawLog?.needsReview, false);
        assert.equal(saved.rawLog?.reviewedBy, admin.id);
      });

      it('욕설로 판단하면 가린 상태를 유지하고 검토 목록에서 뺀다', async () => {
        const { sent, admin } = await sendSuspected('즉시발송 되나요');
        const inList = async () =>
          (await adminChatService.getAdminChatReviews({ limit: 100 })).messages
            .map((m) => m.id)
            .includes(sent.messageId);
        assert.equal(await inList(), true);

        const result = await adminChatService.reviewAdminChatMessage({
          messageId: sent.messageId,
          adminId: admin.id,
          decision: 'KEPT',
        });

        assert.equal(result.content, sent.content);
        assert.equal(await inList(), false);
      });

      it('관리자 둘이 동시에 처리해도 한 명만 성공한다', async () => {
        const { sent, admin } = await sendSuspected('즉시발송 되나요');
        const other = await createAdmin();

        const results = await Promise.allSettled([
          adminChatService.reviewAdminChatMessage({
            messageId: sent.messageId,
            adminId: admin.id,
            decision: 'RESTORED',
          }),
          adminChatService.reviewAdminChatMessage({
            messageId: sent.messageId,
            adminId: other.id,
            decision: 'KEPT',
          }),
        ]);

        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const failed = results.find((r) => r.status === 'rejected');
        assert.equal(failed?.reason.code, 'ADMIN_CHAT_REVIEW_NOT_PENDING');
      });
    });
  }
);
