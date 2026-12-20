import {
  decideFilterAction,
  toMaskedContent,
  toUniqueReasons,
} from './decide-action.util';
import { collectPersonalInfoHits } from './personal-info-filter';
import {
  collectSimilarityCandidates,
  findExactProfanityTiers,
  findSimilarityProfanityTiers,
  loadBannedWordsWithFallback,
  resolveBlockThreshold,
  resolveThreshold,
} from './profanity-filter';
import type {
  FilterChatContentResult,
  FilterDecision,
  FilterHit,
  FilterUserTextDeps,
  FilterUserTextOptions,
  FilterUserTextResult,
} from './types';

export type {
  FilterAction,
  FilterChatContentResult,
  FilterDecision,
  FilterMethod,
  FilterReason,
  FilterReasonCode,
  FilterUserTextDeps,
  FilterUserTextOptions,
  FilterUserTextResult,
} from './types';

export {
  collectSimilarityCandidates,
  collectSimilarityCandidateSpans,
  containsExactProfanity,
  findExactProfanityTiers,
} from './profanity-filter';
export { decideFilterAction } from './decide-action.util';
export {
  ALLOW_PUBLIC_FILTER_FIELDS,
  toPublicFilterFields,
  type PublicFilterFields,
} from './public-filter.util';

/**
 * 사용자 입력 텍스트 클린 필터.
 * 전화/계좌: 후보 span → digits 정규화(전각·한글 숫자·구분자) → classifier.
 * 욕설: Exact 후 Embedding 유사도. LLM 없음.
 *   정확 일치는 단어 경계가 분명하거나 우회 표기면 block, 다른 단어 속에 묻힌 일치면 그 부분만 mask.
 *   유사도가 차단 하한 이상이면 block, 회색 구간(검토 하한 이상)이면 그 단어만 가리고(mask)
 *   PROFANITY_SUSPECTED로 남겨 관리자가 원문(rawLog)을 검토한다.
 * 문장 안 번호(전각 포함)는 span 치환(mask), 번호만·한글 우회 번호는 block.
 */
export const filterUserText = async (
  content: string,
  options: FilterUserTextOptions = {},
  deps: FilterUserTextDeps = {}
): Promise<FilterUserTextResult> => {
  const maskPhone = options.maskPhone ?? true;
  const maskAccount = options.maskAccount ?? true;
  const maskProfanity = options.maskProfanity ?? true;

  const rawContent = content;
  const hits: FilterHit[] = [];

  if (maskProfanity) {
    const words = await loadBannedWordsWithFallback(deps);

    const exact = findExactProfanityTiers(content, words);
    if (exact.block) {
      hits.push({ code: 'PROFANITY', method: 'exact' });
    } else {
      // 단어 경계가 애매한 정확 일치는 회색 구간으로 넘기고, 유사도 검사는 그대로 한다.
      const exactSuspected: FilterHit[] = exact.suspected.map((range) => ({
        code: 'PROFANITY_SUSPECTED',
        method: 'exact',
        range,
      }));
      const reviewThreshold = resolveThreshold(deps);
      const { block, suspected } = await findSimilarityProfanityTiers(
        content,
        deps,
        reviewThreshold,
        resolveBlockThreshold(deps, reviewThreshold)
      );
      if (block) {
        hits.push(block);
      } else {
        hits.push(...exactSuspected, ...suspected);
      }
    }
  }

  hits.push(
    ...collectPersonalInfoHits({
      text: content,
      maskPhone,
      maskAccount,
    })
  );

  const action = decideFilterAction(hits, content);
  const reasons = toUniqueReasons(hits);
  const decision: FilterDecision = { action, reasons };
  const maskedContent = toMaskedContent(content, action, reasons, hits);

  return {
    rawContent,
    maskedContent,
    isFiltered: action !== 'allow',
    decision,
  };
};

/**
 * 채팅 텍스트 필터. 전화·계좌·욕설을 모두 적용한다.
 * 주소는 필터하지 않는다. 원문은 rawContent로 반환한다.
 */
export const filterChatContent = async (
  content: string
): Promise<FilterChatContentResult> =>
  filterUserText(content, {
    maskPhone: true,
    maskAccount: true,
    maskProfanity: true,
  });
