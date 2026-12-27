import type {
  ActiveBannedWord,
  SimilarBannedWord,
} from '../../repositories/banned-word.repository';

export type FilterAction = 'allow' | 'mask' | 'block';

export type FilterReasonCode =
  | 'PROFANITY'
  /** 유사도가 회색 구간(검토 하한 이상, 차단 하한 미만)인 표현. 해당 단어만 가리고 관리자 검토 대상으로 남긴다. */
  | 'PROFANITY_SUSPECTED'
  | 'PERSONAL_INFO_PHONE'
  | 'PERSONAL_INFO_ACCOUNT';

export type FilterMethod = 'exact' | 'similarity' | 'regex' | 'normalized';

/** 공개 결정 근거. 매칭 단어·원문 번호는 넣지 않는다. */
export interface FilterReason {
  code: FilterReasonCode;
  method: FilterMethod;
  similarity?: number;
}

/** 필터 판정. LLM이 만들지 않고 코드가 결정한다. */
export interface FilterDecision {
  action: FilterAction;
  reasons: FilterReason[];
}

export interface FilterUserTextResult {
  maskedContent: string;
  isFiltered: boolean;
  rawContent: string;
  decision: FilterDecision;
}

export interface FilterChatContentResult extends FilterUserTextResult {}

export interface FilterUserTextOptions {
  maskPhone?: boolean;
  maskAccount?: boolean;
  maskProfanity?: boolean;
}

export interface FilterUserTextDeps {
  findActiveBannedWords?: () => Promise<ActiveBannedWord[]>;
  searchSimilarBannedWords?: (
    queryEmbedding: number[]
  ) => Promise<SimilarBannedWord[]>;
  /** 벡터를 구하지 못한 텍스트 자리는 undefined다(API 장애 중 캐시 미스). */
  embed?: (texts: string[]) => Promise<Array<number[] | undefined>>;
  /** 회색 구간 하한(검토 하한). 이 값 이상이면 최소 마스킹한다. */
  similarityThreshold?: number;
  /** 차단 하한. 이 값 이상이면 메시지를 차단한다. */
  blockThreshold?: number;
  hasEmbeddingApiKey?: boolean;
}

export interface TextRange {
  start: number;
  end: number;
}

export interface FilterHit extends FilterReason {
  range?: TextRange;
}

/** 후보 span 정규화 결과 */
export interface NormalizedSpanDigits {
  digits: string;
  hasKoreanDigits: boolean;
  hasFullwidthDigits: boolean;
}
