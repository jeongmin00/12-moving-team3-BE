import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_BANNED_WORDS } from '../../constants/banned-words';
import { filterUserText } from './index';
import { latinKeystrokesToHangul } from './keyboard-layout.util';
import { findExactProfanityTiers } from './profanity-filter';

const words = DEFAULT_BANNED_WORDS.map((word, index) => ({
  id: index + 1,
  word,
  normalizedWord: word,
}));

const tiersOf = (text: string) => findExactProfanityTiers(text, words);

/** 유사도 검사는 끄고(키 없음) 정확 일치만 본다 */
const filterExactOnly = (content: string) =>
  filterUserText(
    content,
    { maskPhone: true, maskAccount: true, maskProfanity: true },
    { findActiveBannedWords: async () => words, hasEmbeddingApiKey: false }
  );

describe('latinKeystrokesToHangul', () => {
  it('2벌식 자판 기준으로 음절을 조합한다', () => {
    assert.equal(latinKeystrokesToHangul('dkssudgktpdy'), '안녕하세요');
    assert.equal(latinKeystrokesToHangul('qudtls'), '병신');
    assert.equal(latinKeystrokesToHangul('wlfkfgksp'), '지랄하네');
  });

  it('Shift 글자와 겹받침·겹모음을 처리한다', () => {
    assert.equal(latinKeystrokesToHangul('Tlqkf'), '씨발');
    assert.equal(latinKeystrokesToHangul('dlfrdj'), '읽어');
    assert.equal(latinKeystrokesToHangul('rhkwk'), '과자');
  });
});

describe('findExactProfanityTiers: 단어 경계가 분명하면 차단', () => {
  for (const text of [
    '시발 왜 이래',
    '병신아 똑바로 해',
    '지랄하네 진짜',
    '시.발',
    '개 새 끼야',
    '꺼져요',
  ]) {
    it(text, () => {
      assert.deepEqual(tiersOf(text), { block: true, suspected: [] });
    });
  }
});

describe('findExactProfanityTiers: 다른 단어 속에 묻힌 일치는 회색 구간', () => {
  const cases: Array<[string, string]> = [
    ['즉시발송 해드릴게요', '시발'],
    ['아저씨 팔 괜찮으세요?', '씨 팔'],
    ['시바스리갈 한 병 깨지지 않게요', '시바'],
    ['또 라이브 방송 해?', '또 라이'],
    ['동생이 졸라대서 결국 샀어', '졸라'],
  ];
  for (const [text, masked] of cases) {
    it(text, () => {
      const result = tiersOf(text);
      assert.equal(result.block, false);
      assert.ok(result.suspected.length > 0);
      assert.ok(
        result.suspected.some(
          (range) => text.slice(range.start, range.end) === masked
        ),
        `가린 구간: ${result.suspected.map((r) => text.slice(r.start, r.end)).join(', ')}`
      );
    });
  }

  it('묻힌 일치와 별개로 분명한 욕설이 있으면 차단한다', () => {
    assert.equal(tiersOf('즉시발송 했다고 시발').block, true);
  });

  it('묻힌 구간을 정규화 비교에서 다시 차단하지 않는다', () => {
    assert.equal(tiersOf('즉시발송 부탁드려요').block, false);
  });
});

describe('findExactProfanityTiers: 우회 표기는 차단', () => {
  for (const text of [
    'sh!t 또 고장',
    'b!tch 같은',
    'f**k 늦었네',
    'qudtls 같은 소리',
    'wlfkfgkspa 진짜',
    'ㅆㅂ 늦겠다',
  ]) {
    it(text, () => {
      assert.equal(tiersOf(text).block, true);
    });
  }

  it('영단어는 자판 변환 대상에서 빠진다', () => {
    for (const text of [
      'schedule check 부탁해요',
      'sofa 먼저 옮길게요',
      'OK 내일 봬요',
    ]) {
      assert.deepEqual(tiersOf(text), { block: false, suspected: [] }, text);
    }
  });

  it('영단어 속 금칙어는 회색 구간으로 둔다', () => {
    const result = tiersOf('shitake 버섯 좋아해요');
    assert.equal(result.block, false);
    assert.equal(result.suspected.length, 1);
  });

  it('ㅋㅋ·ㅎㅎ 같은 자모 표현은 건드리지 않는다', () => {
    assert.deepEqual(tiersOf('ㅋㅋㅋ 알겠어요 ㄱㄱ'), {
      block: false,
      suspected: [],
    });
  });
});

describe('filterUserText: 정확 일치 회색 구간', () => {
  it('묻힌 일치는 그 부분만 가리고 PROFANITY_SUSPECTED로 남긴다', async () => {
    const result = await filterExactOnly('즉시발송 해드릴게요');

    assert.equal(result.decision.action, 'mask');
    assert.equal(result.maskedContent, '즉**송 해드릴게요');
    assert.deepEqual(result.decision.reasons, [
      { code: 'PROFANITY_SUSPECTED', method: 'exact' },
    ]);
    assert.equal(result.rawContent, '즉시발송 해드릴게요');
  });

  it('경계가 분명한 욕설은 기존처럼 차단한다', async () => {
    const result = await filterExactOnly('시발 왜 이래');

    assert.equal(result.decision.action, 'block');
    assert.deepEqual(result.decision.reasons, [
      { code: 'PROFANITY', method: 'exact' },
    ]);
  });
});
