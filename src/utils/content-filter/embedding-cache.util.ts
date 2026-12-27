type EmbedFn = (texts: string[]) => Promise<number[][]>;

/** 벡터 하나가 1536개 숫자(약 12KB)라 2,000개면 25MB 안팎이다. */
export const EMBEDDING_CACHE_MAX_ENTRIES = 2_000;

/**
 * 단어별 임베딩을 서버 메모리에 LRU로 캐시한다.
 * - 같은 단어·같은 모델의 벡터는 항상 같으므로 만료 시간을 두지 않는다.
 * - API가 실패하면 캐시된 단어의 벡터만 돌려주고 나머지는 undefined로 둔다.
 *   캐시된 단어가 하나도 없으면 원래 에러를 그대로 던진다.
 */
export const createCachedEmbed = (
  embed: EmbedFn,
  maxEntries: number = EMBEDDING_CACHE_MAX_ENTRIES
) => {
  // Map은 넣은 순서를 기억하므로, 쓸 때마다 다시 넣으면 맨 앞이 가장 오래 안 쓴 단어가 된다.
  const cache = new Map<string, number[]>();

  const read = (text: string): number[] | undefined => {
    const vector = cache.get(text);
    if (vector) {
      cache.delete(text);
      cache.set(text, vector);
    }
    return vector;
  };

  const write = (text: string, vector: number[]) => {
    cache.delete(text);
    cache.set(text, vector);
    if (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
  };

  return async (texts: string[]): Promise<Array<number[] | undefined>> => {
    const found = new Map<string, number[]>();
    const missing: string[] = [];

    for (const text of new Set(texts)) {
      const vector = read(text);
      if (vector) {
        found.set(text, vector);
      } else {
        missing.push(text);
      }
    }

    if (missing.length > 0) {
      try {
        const vectors = await embed(missing);
        missing.forEach((text, index) => {
          const vector = vectors[index];
          if (vector) {
            found.set(text, vector);
            write(text, vector);
          }
        });
      } catch (error) {
        if (found.size === 0) {
          throw error;
        }
        console.error(
          '[content-filter] embedding failed; check cached tokens only',
          error
        );
      }
    }

    return texts.map((text) => found.get(text));
  };
};
