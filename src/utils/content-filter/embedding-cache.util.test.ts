import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { createCachedEmbed } from './embedding-cache.util';

/** 호출 기록을 남기는 가짜 임베딩. 벡터는 글자 수로 만든다. */
const createEmbedSpy = () => {
  const calls: string[][] = [];
  let failing = false;
  return {
    calls,
    fail: () => {
      failing = true;
    },
    embed: async (texts: string[]) => {
      calls.push(texts);
      if (failing) {
        throw new Error('api down');
      }
      return texts.map((text) => [text.length]);
    },
  };
};

describe('createCachedEmbed', () => {
  it('이미 계산한 단어는 API를 다시 부르지 않는다', async () => {
    const spy = createEmbedSpy();
    const cached = createCachedEmbed(spy.embed);

    await cached(['안녕', '견적']);
    const vectors = await cached(['견적', '안녕']);

    assert.deepEqual(vectors, [[2], [2]]);
    assert.equal(spy.calls.length, 1);
  });

  it('처음 보는 단어만 모아 한 번 요청하고 순서를 지킨다', async () => {
    const spy = createEmbedSpy();
    const cached = createCachedEmbed(spy.embed);

    await cached(['이사']);
    const vectors = await cached(['냉장고', '이사', '세탁기계']);

    assert.deepEqual(vectors, [[3], [2], [4]]);
    assert.deepEqual(spy.calls[1], ['냉장고', '세탁기계']);
  });

  it('가득 차면 가장 오래 쓰지 않은 단어부터 지운다', async () => {
    const spy = createEmbedSpy();
    const cached = createCachedEmbed(spy.embed, 2);

    await cached(['가가']);
    await cached(['나나']);
    await cached(['가가']); // 다시 써서 최근 단어가 된다
    await cached(['다다']); // '나나'가 지워진다
    await cached(['가가']);
    assert.equal(spy.calls.length, 3);

    await cached(['나나']);
    assert.equal(spy.calls.length, 4);
  });

  it('API가 실패해도 캐시된 단어의 벡터는 돌려준다', async () => {
    const log = mock.method(console, 'error', () => {});
    const spy = createEmbedSpy();
    const cached = createCachedEmbed(spy.embed);

    await cached(['안녕']);
    spy.fail();

    assert.deepEqual(await cached(['안녕', '새단어']), [[2], undefined]);
    assert.equal(log.mock.callCount(), 1);
    log.mock.restore();
  });

  it('캐시된 단어가 없으면 API 에러를 그대로 던진다', async () => {
    const spy = createEmbedSpy();
    spy.fail();

    await assert.rejects(() => createCachedEmbed(spy.embed)(['새단어']));
  });
});
