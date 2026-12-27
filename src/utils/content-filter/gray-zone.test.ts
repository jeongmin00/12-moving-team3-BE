import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterUserText } from './index';
import { collectSimilarityCandidateSpans } from './profanity-filter';

/**
 * 토큰별 유사도를 직접 지정하는 스텁.
 * embed는 토큰마다 [점수] 벡터를 돌려주고, search는 그 점수를 그대로 hit 유사도로 돌려준다.
 */
const withScores = (scores: Record<string, number>) => ({
  findActiveBannedWords: async () => [
    { id: 1, word: '씨발', normalizedWord: '씨발' },
  ],
  hasEmbeddingApiKey: true,
  similarityThreshold: 0.55,
  blockThreshold: 0.7,
  embed: async (texts: string | string[]) =>
    (Array.isArray(texts) ? texts : [texts]).map((token) => [
      scores[token] ?? 0.1,
    ]),
  searchSimilarBannedWords: async (queryEmbedding: number[]) => [
    { id: 1, word: '씨발', similarity: queryEmbedding[0] ?? 0 },
  ],
});

const filterWithScores = (content: string, scores: Record<string, number>) =>
  filterUserText(
    content,
    { maskPhone: true, maskAccount: true, maskProfanity: true },
    withScores(scores)
  );

describe('collectSimilarityCandidateSpans', () => {
  it('토큰 위치가 원문 위치와 같다', () => {
    const text = '오늘 쓉알 진짜 쓉알';
    const spans = collectSimilarityCandidateSpans(text);
    const target = spans.find((span) => span.token === '쓉알');

    assert.ok(target);
    assert.equal(target.ranges.length, 2);
    for (const range of target.ranges) {
      assert.equal(text.slice(range.start, range.end), '쓉알');
    }
  });

  it('허용어를 같은 길이로 덮어 뒤쪽 토큰 위치가 밀리지 않는다', () => {
    const text = '시발점 근처 쓉알';
    const spans = collectSimilarityCandidateSpans(text);
    const target = spans.find((span) => span.token === '쓉알');

    assert.ok(target);
    assert.equal(
      text.slice(target.ranges[0]!.start, target.ranges[0]!.end),
      '쓉알'
    );
    assert.equal(
      spans.some((span) => span.token.includes('시발')),
      false
    );
  });
});

describe('filterUserText 회색 구간', () => {
  it('임베딩을 구하지 못한 단어가 있어도 나머지 단어는 검사한다', async () => {
    const deps = withScores({ 쓉알: 0.62 });
    const result = await filterUserText(
      '아 쓉알 늦네',
      { maskPhone: true, maskAccount: true, maskProfanity: true },
      {
        ...deps,
        embed: async (texts: string[]) =>
          texts.map((token) => (token === '쓉알' ? [0.62] : undefined)),
      }
    );

    assert.equal(result.maskedContent, '아 ** 늦네');
  });

  it('차단 하한 이상이면 block', async () => {
    const result = await filterWithScores('아 쓉알 늦네', { 쓉알: 0.75 });

    assert.equal(result.decision.action, 'block');
    assert.equal(result.decision.reasons[0]?.code, 'PROFANITY');
  });

  it('회색 구간이면 그 단어만 *로 가리고 PROFANITY_SUSPECTED로 남긴다', async () => {
    const result = await filterWithScores('아 쓉알 늦네', { 쓉알: 0.62 });

    assert.equal(result.decision.action, 'mask');
    assert.equal(result.maskedContent, '아 ** 늦네');
    assert.equal(result.rawContent, '아 쓉알 늦네');
    assert.equal(result.isFiltered, true);
    assert.deepEqual(
      result.decision.reasons.map((reason) => reason.code),
      ['PROFANITY_SUSPECTED']
    );
  });

  it('같은 단어가 여러 번 나오면 모두 가린다', async () => {
    const result = await filterWithScores('쓉알 쓉알', { 쓉알: 0.6 });

    assert.equal(result.maskedContent, '** **');
  });

  it('검토 하한 미만이면 allow', async () => {
    const result = await filterWithScores('병원 앞에서 봬요', { 앞에서: 0.4 });

    assert.equal(result.decision.action, 'allow');
    assert.equal(result.maskedContent, '병원 앞에서 봬요');
  });

  it('차단 토큰과 회색 구간 토큰이 함께 있으면 block이 우선한다', async () => {
    const result = await filterWithScores('쓉알 그리고 븅신', {
      쓉알: 0.62,
      븅신: 0.8,
    });

    assert.equal(result.decision.action, 'block');
  });

  it('회색 구간 단어와 문장 안 전화번호는 둘 다 가린다', async () => {
    const result = await filterWithScores('쓉알 010-1234-5678 로 연락줘', {
      쓉알: 0.6,
    });

    assert.equal(result.decision.action, 'mask');
    assert.match(result.maskedContent, /^\*\* \[전화번호\]/);
    assert.equal(result.maskedContent.includes('쓉알'), false);
  });

  it('차단 하한이 검토 하한보다 낮게 들어오면 회색 구간 없이 기존처럼 block', async () => {
    const result = await filterUserText(
      '아 쓉알 늦네',
      { maskPhone: true, maskAccount: true, maskProfanity: true },
      { ...withScores({ 쓉알: 0.6 }), blockThreshold: 0.5 }
    );

    assert.equal(result.decision.action, 'block');
  });

  it('임베딩이 실패하면 유사도 검사만 건너뛴다(fail-open)', async () => {
    const result = await filterUserText(
      '아 쓉알 늦네',
      { maskPhone: true, maskAccount: true, maskProfanity: true },
      {
        ...withScores({}),
        embed: async () => {
          throw new Error('embedding down');
        },
      }
    );

    assert.equal(result.decision.action, 'allow');
  });
});

describe('filterUserText 회색 구간 경계값', () => {
  it('검토 하한과 정확히 같은 점수는 회색 구간(mask)', async () => {
    const result = await filterWithScores('아 쓉알 늦네', { 쓉알: 0.55 });

    assert.equal(result.decision.action, 'mask');
  });

  it('차단 하한과 정확히 같은 점수는 block', async () => {
    const result = await filterWithScores('아 쓉알 늦네', { 쓉알: 0.7 });

    assert.equal(result.decision.action, 'block');
  });

  it('검토 하한 바로 아래(0.549)는 allow', async () => {
    const result = await filterWithScores('아 쓉알 늦네', { 쓉알: 0.549 });

    assert.equal(result.decision.action, 'allow');
  });

  it('정확 일치 금칙어가 있으면 회색 구간 단어가 같이 있어도 block', async () => {
    const result = await filterWithScores('씨발 쓉알', { 쓉알: 0.6 });

    assert.equal(result.decision.action, 'block');
  });
});

describe('차단 하한 결정', () => {
  it('잘못된 차단 하한(1 초과)이 들어오면 기본값 0.77을 쓴다', async () => {
    const deps = { ...withScores({ 쓉알: 0.75 }), blockThreshold: 1.5 };
    const result = await filterUserText(
      '아 쓉알 늦네',
      { maskPhone: true, maskAccount: true, maskProfanity: true },
      deps
    );

    // 0.75는 기본 차단 하한(0.77)보다 낮으므로 회색 구간
    assert.equal(result.decision.action, 'mask');
  });

  it('차단 하한을 지정하지 않으면 기본값 0.77 기준으로 나뉜다', async () => {
    const { blockThreshold: _unused, ...deps } = withScores({ 쓉알: 0.78 });
    const result = await filterUserText(
      '아 쓉알 늦네',
      { maskPhone: true, maskAccount: true, maskProfanity: true },
      deps
    );

    assert.equal(result.decision.action, 'block');
  });
});
