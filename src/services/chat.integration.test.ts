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
    let chatRepository: typeof import('../repositories/chat-room.repository');

    before(() => {
      ({ prisma } = require('../lib/prisma'));
      chatRoomService = require('./chat-room.service');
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
          -readonly [K in keyof typeof chatRepository]: (typeof chatRepository)[K];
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
            await prisma.chatRoom.count({ where: { communityPostId: post.id } }),
            1
          );
        }
      });
    });
  }
);
