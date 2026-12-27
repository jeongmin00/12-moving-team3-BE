import {
  BANNED_WORD_MAX_SIMILARITY_CANDIDATES,
  BANNED_WORD_SIMILARITY_TOP_K,
  DEFAULT_BANNED_WORDS,
  DEFAULT_BANNED_WORD_BLOCK_THRESHOLD,
  DEFAULT_BANNED_WORD_SIMILARITY_THRESHOLD,
} from '../../constants/banned-words';
import env from '../../config/env';
import * as bannedWordRepository from '../../repositories/banned-word.repository';
import type {
  ActiveBannedWord,
  SimilarBannedWord,
} from '../../repositories/banned-word.repository';
import { embed } from '../embeddings.util';
import { createCachedEmbed } from './embedding-cache.util';
import { latinKeystrokesToHangul } from './keyboard-layout.util';
import {
  coverAllowlistedSpans,
  normalizeForProfanityMatch,
  removeAllowlistedSpans,
} from './profanity-normalize.util';
import { mergeOverlappingRanges } from './range.util';
import type {
  FilterHit,
  FilterReason,
  FilterUserTextDeps,
  TextRange,
} from './types';

/** Embedding 유사도 후보 토큰. 완성형 한글·영숫자만 (자모-only ㅋㅋ·ㅎㅎ 등 제외). */
const SIMILARITY_TOKEN_PATTERN = /[가-힣a-zA-Z0-9]{2,12}/g;

/** Exact에서 글자 사이에 허용하는 우회 구분자 (! ~ 포함) */
const PROFANITY_SEPARATOR_CLASS = '[\\s._@#$%^&*()!~\\-]*';

/** 서버 프로세스가 공유하는 단어 임베딩 캐시 */
const cachedEmbed = createCachedEmbed(embed);

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const uniqueNonEmpty = (values: Array<string | null | undefined>): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }

  return result;
};

/** 단어 글자 사이에 공백·구분자 삽입을 허용하는 Exact 패턴 */
const toFlexibleProfanityPattern = (word: string): RegExp => {
  const chars = [...word].map(escapeRegExp);
  return new RegExp(chars.join(PROFANITY_SEPARATOR_CLASS), 'gi');
};

const fallbackBannedWords = (): ActiveBannedWord[] =>
  DEFAULT_BANNED_WORDS.map((word, index) => ({
    id: -(index + 1),
    word,
    normalizedWord: word,
  }));

const isValidThreshold = (value: number): boolean =>
  Number.isFinite(value) && value > 0 && value <= 1;

/** 차단 하한. 검토 하한보다 낮게 잡히면 검토 하한과 같게 맞춘다(회색 구간 없음 = 기존 동작). */
const resolveBlockThreshold = (
  deps: FilterUserTextDeps | undefined,
  reviewThreshold: number
): number => {
  const candidates = [
    deps?.blockThreshold,
    env.bannedWordBlockThreshold,
    DEFAULT_BANNED_WORD_BLOCK_THRESHOLD,
  ];
  const picked = candidates.find(
    (value): value is number => value != null && isValidThreshold(value)
  );
  return Math.max(picked ?? reviewThreshold, reviewThreshold);
};

const resolveThreshold = (deps?: FilterUserTextDeps): number => {
  if (deps?.similarityThreshold != null) {
    return deps.similarityThreshold;
  }

  const fromEnv = env.bannedWordSimilarityThreshold;
  if (Number.isFinite(fromEnv) && fromEnv > 0 && fromEnv <= 1) {
    return fromEnv;
  }

  return DEFAULT_BANNED_WORD_SIMILARITY_THRESHOLD;
};

/**
 * 금칙어 Exact 매칭. 허용어 구간을 지운 사본으로 검사한다.
 * 1) 글자 사이 구분자 변형 허용 매칭
 * 2) 정규화 사본(한글 사이 숫자·영문 제거, 변형 음절 매핑)끼리 붙어 있는 경우만 비교
 *    — 정규화가 일상어도 바꾸므로('빨리' → '발리') 구분자를 건너 이어 붙이지 않는다.
 */
export const containsExactProfanity = (
  text: string,
  words: ActiveBannedWord[]
): boolean => {
  const comparable = removeAllowlistedSpans(text);
  const targets = uniqueNonEmpty(
    words.flatMap((item) => [item.word, item.normalizedWord])
  );

  const hasFlexibleMatch = targets.some((word) => {
    const pattern = toFlexibleProfanityPattern(word);
    pattern.lastIndex = 0;
    return pattern.test(comparable);
  });
  if (hasFlexibleMatch) {
    return true;
  }

  const normalizedText = normalizeForProfanityMatch(comparable);
  return targets.some((word) => {
    const normalizedWord = normalizeForProfanityMatch(word);
    return (
      normalizedWord.length >= 2 && normalizedText.includes(normalizedWord)
    );
  });
};

/* ---------------- 정확 일치: 단어 경계에 따라 차단·회색 구간 ---------------- */

/** 금칙어 바로 뒤에 붙어도 욕설로 보는 조사·어미의 첫 글자 (예: '병신아', '지랄하네', '꺼져요') */
const ATTACHABLE_SUFFIX_CHARS = new Set([
  ...'이가은는을를도만의에랑아야로하해했한할함같네냐니라요지고어여다게',
]);
const HANGUL_SYLLABLE = /[가-힣]/;
const LATIN_LETTER = /[a-zA-Z]/;

/**
 * 금칙어 일치 구간이 단어 경계에 깔끔하게 놓이지 않았는지.
 * - 앞에 한글 음절이 붙음: 더 긴 단어 속에 묻힌 정상어일 수 있다 ('즉시발송', '아저씨 팔')
 * - 뒤에 조사·어미가 아닌 한글 음절이 붙음: 다른 단어의 앞부분일 수 있다 ('시바스리갈', '또 라이브')
 * - 영문 금칙어는 앞뒤에 영문자가 붙으면 다른 영단어일 수 있다
 */
const isAmbiguousBoundary = (
  text: string,
  start: number,
  end: number
): boolean => {
  const prev = text[start - 1] ?? '';
  const next = text[end] ?? '';

  if (LATIN_LETTER.test(text[start] ?? '')) {
    return LATIN_LETTER.test(prev) || LATIN_LETTER.test(next);
  }
  if (HANGUL_SYLLABLE.test(prev)) {
    return true;
  }
  return HANGUL_SYLLABLE.test(next) && !ATTACHABLE_SUFFIX_CHARS.has(next);
};

/** 영문 금칙어의 기호·숫자 대체 표기 ('sh!t', 'f*ck'). 가운데 글자는 '*'로 가린 것도 본다. */
const LEET_ALTERNATIVES: Readonly<Record<string, string>> = {
  a: 'a@4',
  e: 'e3',
  i: 'i!1|l',
  o: 'o0',
  s: 's$5',
  t: 't7+',
  u: 'uv',
};

const toLeetPattern = (word: string): RegExp => {
  const chars = [...word.toLowerCase()];
  const classes = chars.map((char, index) => {
    const alternatives = LEET_ALTERNATIVES[char] ?? char;
    const isMiddle = index > 0 && index < chars.length - 1;
    return `[${alternatives}${isMiddle ? '*' : ''}]`;
  });
  return new RegExp(`(?<![a-z])${classes.join('')}(?![a-z])`, 'i');
};

/** 한글 자판으로 칠 것을 영문 상태로 친 토큰 후보 ('wlfkfgkspa' = 지랄하네) */
const LATIN_KEYSTROKE_TOKEN = /[a-zA-Z]{4,}/g;
const LONE_JAMO = /[ㄱ-ㅎㅏ-ㅣ]/g;
const JAMO_RUN = /[ㄱ-ㅎㅏ-ㅣ]{2,}/g;
const TENSE_TO_PLAIN: Readonly<Record<string, string>> = {
  ㄲ: 'ㄱ',
  ㄸ: 'ㄷ',
  ㅃ: 'ㅂ',
  ㅆ: 'ㅅ',
  ㅉ: 'ㅈ',
};

/**
 * 정확 일치를 피하려는 표기. 찾으면 우회 의도가 분명하다고 보고 차단한다.
 * 1) 영문 금칙어의 기호·숫자 대체 ('sh!t', 'b!tch', 'f**k')
 * 2) 한글 자판을 영문 상태로 친 표기 ('qudtls'). 영단어를 바꾸면 홀로 남는 자모가 많으므로,
 *    완성 음절로 거의 다 바뀌는 토큰(홀로 남는 자모 1개 이하)만 본다.
 * 3) 된소리 초성 축약 ('ㅆㅂ' → 'ㅅㅂ')
 */
const containsEvasiveProfanity = (text: string, targets: string[]): boolean => {
  const latinTargets = targets.filter((word) => /^[a-z]+$/i.test(word));
  if (latinTargets.some((word) => toLeetPattern(word).test(text))) {
    return true;
  }

  const hangulTargets = targets
    .filter((word) => /[가-힣ㄱ-ㅎ]/.test(word))
    .map((word) => normalizeForProfanityMatch(word))
    .filter((word) => word.length >= 2);

  for (const token of text.match(LATIN_KEYSTROKE_TOKEN) ?? []) {
    const converted = latinKeystrokesToHangul(token);
    if ((converted.match(LONE_JAMO) ?? []).length > 1) {
      continue;
    }
    const normalized = normalizeForProfanityMatch(converted);
    if (hangulTargets.some((word) => normalized.includes(word))) {
      return true;
    }
  }

  const jamoTargets = hangulTargets.filter((word) =>
    /^[ㄱ-ㅎㅏ-ㅣ]+$/.test(word)
  );
  for (const run of text.match(JAMO_RUN) ?? []) {
    const plain = [...run].map((jamo) => TENSE_TO_PLAIN[jamo] ?? jamo).join('');
    if (plain !== run && jamoTargets.some((word) => plain.includes(word))) {
      return true;
    }
  }

  return false;
};

export interface ExactProfanityResult {
  /** 단어 경계가 분명한 일치나 우회 표기가 있으면 메시지 차단 */
  block: boolean;
  /** 단어 경계가 애매한 일치 구간. 그 부분만 가리고 관리자 검토로 넘긴다. */
  suspected: TextRange[];
}

/**
 * 금칙어 정확 일치를 단어 경계에 따라 나눈다.
 * - 경계가 분명한 일치('시발 왜 이래', '병신아', '시.발') → 차단
 * - 다른 단어 속에 묻힌 일치('즉시발송', '아저씨 팔') → 회색 구간(그 부분만 마스킹 + 검토)
 * - 정규화 사본 일치('씨빨')와 우회 표기('sh!t', 'qudtls', 'ㅆㅂ') → 차단
 * 회색 구간도 단어는 가리므로 욕설 노출은 늘지 않고, 정상 메시지가 통째로 사라지는 경우만 줄어든다.
 */
export const findExactProfanityTiers = (
  text: string,
  words: ActiveBannedWord[]
): ExactProfanityResult => {
  const covered = coverAllowlistedSpans(text);
  const targets = uniqueNonEmpty(
    words.flatMap((item) => [item.word, item.normalizedWord])
  );
  const ambiguous: TextRange[] = [];

  for (const word of targets) {
    for (const match of covered.matchAll(toFlexibleProfanityPattern(word))) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (!isAmbiguousBoundary(covered, start, end)) {
        return { block: true, suspected: [] };
      }
      ambiguous.push({ start, end });
    }
  }

  // 애매한 구간을 덮은 사본으로 나머지 검사를 한다 (같은 글자를 정규화 비교에서 다시 차단하지 않도록)
  let rest = covered;
  for (const range of ambiguous) {
    rest =
      rest.slice(0, range.start) +
      '|'.repeat(range.end - range.start) +
      rest.slice(range.end);
  }

  const normalizedRest = normalizeForProfanityMatch(rest);
  const hasNormalizedMatch = targets.some((word) => {
    const normalizedWord = normalizeForProfanityMatch(word);
    return (
      normalizedWord.length >= 2 && normalizedRest.includes(normalizedWord)
    );
  });
  if (hasNormalizedMatch || containsEvasiveProfanity(rest, targets)) {
    return { block: true, suspected: [] };
  }

  return { block: false, suspected: mergeOverlappingRanges(ambiguous) };
};

/** 유사도 검사 후보 토큰. 허용어 구간을 지운 뒤 뽑고, 자모-only·한 글자는 패턴에서 제외된다. */
export const collectSimilarityCandidates = (text: string): string[] => {
  const matches =
    removeAllowlistedSpans(text).match(SIMILARITY_TOKEN_PATTERN) ?? [];
  const unique = uniqueNonEmpty(matches);

  return unique.slice(0, BANNED_WORD_MAX_SIMILARITY_CANDIDATES);
};

/**
 * 후보 토큰과 원문에서의 위치. 허용어는 같은 길이로 덮은 사본에서 찾으므로 위치가 원문과 같다.
 * 같은 토큰이 여러 번 나오면 위치를 모두 모은다.
 */
export const collectSimilarityCandidateSpans = (
  text: string
): Array<{ token: string; ranges: TextRange[] }> => {
  const covered = coverAllowlistedSpans(text);
  const byToken = new Map<string, TextRange[]>();
  const pattern = new RegExp(SIMILARITY_TOKEN_PATTERN.source, 'g');

  for (const match of covered.matchAll(pattern)) {
    const token = match[0];
    const start = match.index ?? 0;
    const ranges = byToken.get(token) ?? [];
    ranges.push({ start, end: start + token.length });
    byToken.set(token, ranges);
  }

  return [...byToken.entries()]
    .slice(0, BANNED_WORD_MAX_SIMILARITY_CANDIDATES)
    .map(([token, ranges]) => ({ token, ranges }));
};

export interface SimilarityProfanityResult {
  /** 차단 하한 이상 hit가 있으면 최고 점수 하나 */
  block: FilterReason | null;
  /** 회색 구간 토큰. 위치를 담아 해당 단어만 마스킹한다. */
  suspected: FilterHit[];
}

/**
 * 토큰별 최고 유사도로 차단·회색 구간을 나눈다.
 * - 최고 점수 >= blockThreshold: 메시지 차단
 * - reviewThreshold <= 점수 < blockThreshold: 그 토큰만 마스킹 + 관리자 검토
 * 임베딩·검색 실패 시 유사도 검사만 건너뛴다(fail-open). 매칭 단어는 공개 JSON에 넣지 않는다.
 */
export const findSimilarityProfanityTiers = async (
  text: string,
  deps: FilterUserTextDeps,
  reviewThreshold: number,
  blockThreshold: number
): Promise<SimilarityProfanityResult> => {
  const empty: SimilarityProfanityResult = { block: null, suspected: [] };
  const hasKey = deps.hasEmbeddingApiKey ?? Boolean(env.openaiApiKey);
  if (!hasKey) {
    return empty;
  }

  const spans = collectSimilarityCandidateSpans(text);
  if (spans.length === 0) {
    return empty;
  }

  const embedFn = deps.embed ?? cachedEmbed;
  const searchFn =
    deps.searchSimilarBannedWords ??
    ((queryEmbedding: number[]) =>
      bannedWordRepository.searchSimilarBannedWords({
        queryEmbedding,
        limit: BANNED_WORD_SIMILARITY_TOP_K,
      }));

  // API 장애 중 캐시에 없는 단어는 undefined로 와서 아래에서 건너뛴다.
  let vectors: Array<number[] | undefined>;
  try {
    vectors = await embedFn(spans.map((span) => span.token));
  } catch (error) {
    console.error('[content-filter] embedding failed; skip similarity', error);
    return empty;
  }

  if (vectors.length !== spans.length) {
    return empty;
  }

  let bestBlock: number | null = null;
  const suspected: FilterHit[] = [];

  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index];
    const queryEmbedding = vectors[index];
    if (!span || !queryEmbedding) {
      continue;
    }

    let hits: SimilarBannedWord[];
    try {
      hits = await searchFn(queryEmbedding);
    } catch (error) {
      console.error(
        '[content-filter] similarity search failed; skip token',
        error
      );
      continue;
    }

    const tokenBest = hits.reduce<number | null>((best, hit) => {
      if (!Number.isFinite(hit.similarity)) return best;
      return best == null || hit.similarity > best ? hit.similarity : best;
    }, null);

    if (tokenBest == null || tokenBest < reviewThreshold) {
      continue;
    }

    if (tokenBest >= blockThreshold) {
      if (bestBlock == null || tokenBest > bestBlock) {
        bestBlock = tokenBest;
      }
      continue;
    }

    for (const range of span.ranges) {
      suspected.push({
        code: 'PROFANITY_SUSPECTED',
        method: 'similarity',
        similarity: tokenBest,
        range,
      });
    }
  }

  return {
    block:
      bestBlock == null
        ? null
        : { code: 'PROFANITY', method: 'similarity', similarity: bestBlock },
    suspected,
  };
};

/**
 * Embedding 유사도 검색. 임계값 이상 hit 중 최고 점수 하나만 reason으로 반환한다.
 * 매칭 단어는 공개 JSON에 넣지 않는다.
 */
export const findSimilarityProfanity = async (
  text: string,
  deps: FilterUserTextDeps,
  threshold: number
): Promise<FilterReason | null> => {
  const hasKey = deps.hasEmbeddingApiKey ?? Boolean(env.openaiApiKey);
  if (!hasKey) {
    return null;
  }

  const candidates = collectSimilarityCandidates(text);
  if (candidates.length === 0) {
    return null;
  }

  const embedFn = deps.embed ?? embed;
  const searchFn =
    deps.searchSimilarBannedWords ??
    ((queryEmbedding: number[]) =>
      bannedWordRepository.searchSimilarBannedWords({
        queryEmbedding,
        limit: BANNED_WORD_SIMILARITY_TOP_K,
      }));

  let vectors: Array<number[] | undefined>;
  try {
    vectors = await embedFn(candidates);
  } catch (error) {
    console.error('[content-filter] embedding failed; skip similarity', error);
    return null;
  }

  if (vectors.length !== candidates.length) {
    return null;
  }

  let bestSimilarity: number | null = null;

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const queryEmbedding = vectors[index];
    if (!candidate || !queryEmbedding) {
      continue;
    }

    let hits: SimilarBannedWord[];
    try {
      hits = await searchFn(queryEmbedding);
    } catch (error) {
      console.error(
        '[content-filter] similarity search failed; skip token',
        error
      );
      continue;
    }

    for (const hit of hits) {
      if (!Number.isFinite(hit.similarity) || hit.similarity < threshold) {
        continue;
      }
      if (bestSimilarity == null || hit.similarity > bestSimilarity) {
        bestSimilarity = hit.similarity;
      }
    }
  }

  if (bestSimilarity == null) {
    return null;
  }

  return {
    code: 'PROFANITY',
    method: 'similarity',
    similarity: bestSimilarity,
  };
};

export const loadBannedWordsWithFallback = async (
  deps: FilterUserTextDeps
): Promise<ActiveBannedWord[]> => {
  const findWords =
    deps.findActiveBannedWords ?? bannedWordRepository.findActiveBannedWords;

  try {
    const words = await findWords();
    return words.length > 0 ? words : fallbackBannedWords();
  } catch (error) {
    console.error(
      '[content-filter] banned word lookup failed; use fallback',
      error
    );
    return fallbackBannedWords();
  }
};

export { resolveBlockThreshold, resolveThreshold };
