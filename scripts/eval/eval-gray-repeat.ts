/**
 * 회색 구간 반복 측정 스크립트.
 *
 * 2차에서는 개발 150 / 홀드아웃 150 한 쌍으로 "기준 정하기 → 홀드아웃 1회 측정"을 했다.
 * 한 번의 측정은 우연일 수 있으므로, 서로 다른 세션에서 따로 만든 평가 세트 여러 쌍에
 * 같은 절차를 반복하고 결과를 평균과 범위로 본다.
 *
 * 실행: npx ts-node --transpile-only scripts/eval/eval-gray-repeat.ts
 *   - OPENAI_API_KEY 필요 (임베딩은 .embedding-cache.json에 캐시)
 *   - 대상: 2차 세트(content-filter-gray-dev/holdout.json)와 repeat/gray-r*-dev/holdout.json
 *   - 결과: scripts/eval/content-filter-eval-result.gray-repeat.md
 *
 * 세트마다 하는 일 (결과를 보기 전에 정한 규칙, README의 2차 절차와 같음)
 *   1. 검토 하한은 0.55로 고정
 *   2. 개발 세트에서 차단 하한 후보(0.55~0.79, 0.02 간격) 중
 *      "유사도 때문에 차단되는 정상 대화가 0건인 가장 낮은 값"을 고른다
 *   3. 고른 값으로 홀드아웃을 한 번만 측정한다
 * 비교용으로 운영 값(0.77)을 그대로 홀드아웃에 적용한 결과와, 종료 시점 D(0.55 단일)도 같이 낸다.
 *
 * 4차: 정확 일치를 단어 경계에 따라 차단·회색 구간으로 나누고 우회 표기(자판·기호·된소리 초성)를
 * 차단하도록 바꾼 현재 src(findExactProfanityTiers)를, 3차 방식(정확 일치 전부 차단)과 운영 값 0.77로 비교한다.
 *   - r0~r4: 규칙을 만들 때 결과를 본 세트 (개발용)
 *   - repeat/gray-h*.json: 규칙을 정한 뒤 새 세션에서 만든 홀드아웃, 한 번만 측정
 */
import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';

// 로컬 DB 없이 돌리기 위해 Prisma 의존 모듈을 스텁한다. (eval-content-filter.ts와 같음)
const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, ...rest: unknown[]) {
  if (/repositories[\\/]banned-word\.repository$/.test(request)) {
    return {
      findActiveBannedWords: async () => [],
      searchSimilarBannedWords: async () => [],
    };
  }
  return originalLoad.call(this, request, ...rest);
};

/* eslint-disable @typescript-eslint/no-require-imports */
require('dotenv/config');
const {
  DEFAULT_BANNED_WORDS,
  DEFAULT_BANNED_WORD_BLOCK_THRESHOLD,
  BANNED_WORD_SIMILARITY_TOP_K,
  BANNED_WORD_MAX_SIMILARITY_CANDIDATES,
} = require('../../src/constants/banned-words');
const {
  containsExactProfanity,
  collectSimilarityCandidates,
  findExactProfanityTiers,
} = require('../../src/utils/content-filter/profanity-filter');
/* eslint-enable @typescript-eslint/no-require-imports */

interface Case {
  label: 'profanity' | 'clean' | 'phone' | 'account';
  group: string;
  text: string;
}
type Decision = 'block' | 'mask' | 'allow';

const REVIEW = 0.55;
const BLOCK_CANDIDATES = Array.from({ length: 13 }, (_, i) =>
  Number((0.55 + i * 0.02).toFixed(2))
);
const PRODUCTION_BLOCK: number = DEFAULT_BANNED_WORD_BLOCK_THRESHOLD;

const bannedWords = (DEFAULT_BANNED_WORDS as string[]).map((word, index) => ({
  id: index + 1,
  word,
  normalizedWord: word.toLowerCase().replace(/[\s._\-*@#$%^&()]+/g, ''),
}));

/* ---------- 종료 시점 D 재현 (eval-content-filter.ts와 같은 정의) ---------- */
const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const legacyExactPatterns = [
  ...new Set(
    bannedWords.flatMap((w) => [w.word, w.normalizedWord]).filter(Boolean)
  ),
].map(
  (w) =>
    new RegExp([...w].map(escapeRegExp).join('[\\s._@#$%^&*()!~\\-]*'), 'i')
);
const legacyExact = (t: string) => legacyExactPatterns.some((p) => p.test(t));
const preAllowlistCandidates = (t: string): string[] =>
  [...new Set(t.match(/[가-힣a-zA-Z0-9]{2,12}/g) ?? [])].slice(
    0,
    BANNED_WORD_MAX_SIMILARITY_CANDIDATES
  );

/* ---------- 임베딩 ---------- */
const cachePath = path.join(__dirname, '.embedding-cache.json');
const cache: Record<string, number[]> = fs.existsSync(cachePath)
  ? JSON.parse(fs.readFileSync(cachePath, 'utf8'))
  : {};
const embedMany = async (texts: string[]) => {
  const missing = [...new Set(texts)].filter((t) => !cache[t]);
  if (missing.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { embed } = require('../../src/utils/embeddings.util');
    for (let i = 0; i < missing.length; i += 100) {
      const batch = missing.slice(i, i + 100);
      const vectors: number[][] = await embed(batch);
      batch.forEach((t, j) => {
        cache[t] = vectors[j];
      });
    }
    fs.writeFileSync(cachePath, JSON.stringify(cache));
  }
};
const cosine = (a: number[], b: number[]) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
};
const tokenScores = (tokens: string[]) =>
  tokens.map((tok) =>
    Math.max(...bannedWords.map((w) => cosine(cache[tok], cache[w.word])))
  );
const topKBest = (tokens: string[]) =>
  Math.max(
    -1,
    ...tokens.map(
      (tok) =>
        bannedWords
          .map((w) => cosine(cache[tok], cache[w.word]))
          .sort((x, y) => y - x)
          .slice(0, BANNED_WORD_SIMILARITY_TOP_K)[0]
    )
  );

/* ---------- 판정 ---------- */
const exactNow = (t: string): boolean => containsExactProfanity(t, bannedWords);
const decideGray = (t: string, block: number): Decision => {
  if (exactNow(t)) return 'block';
  const s = tokenScores(collectSimilarityCandidates(t));
  if (s.some((x) => x >= block)) return 'block';
  if (s.some((x) => x >= REVIEW)) return 'mask';
  return 'allow';
};
/** 현재 src: 단어 경계가 애매한 정확 일치는 회색 구간, 우회 표기는 차단 */
const decideCurrent = (t: string, block: number): Decision => {
  const exact = findExactProfanityTiers(t, bannedWords);
  if (exact.block) return 'block';
  const s = tokenScores(collectSimilarityCandidates(t));
  if (s.some((x) => x >= block)) return 'block';
  if (exact.suspected.length > 0 || s.some((x) => x >= REVIEW)) return 'mask';
  return 'allow';
};
const decideD = (t: string): boolean =>
  legacyExact(t) || topKBest(preAllowlistCandidates(t)) >= 0.55;

const load = (file: string): Case[] =>
  JSON.parse(fs.readFileSync(file, 'utf8')).cases;
const split = (cases: Case[]) => ({
  profanity: cases.filter((c) => c.label === 'profanity'),
  clean: cases.filter(
    (c) => c.label === 'clean' && c.group !== '숫자 포함 정상'
  ),
});

/** 개발 세트에서 차단 하한 고르기: 유사도 때문에 차단되는 정상 대화가 0건인 가장 낮은 값 */
const chooseBlock = (dev: Case[]) => {
  const { clean } = split(dev);
  for (const block of BLOCK_CANDIDATES) {
    const simBlocked = clean.filter(
      (c) => !exactNow(c.text) && decideGray(c.text, block) === 'block'
    );
    if (simBlocked.length === 0) return { block, found: true };
  }
  return { block: BLOCK_CANDIDATES[BLOCK_CANDIDATES.length - 1], found: false };
};

const measure = (holdout: Case[], block: number) => {
  const { profanity, clean } = split(holdout);
  const p = profanity.map((c) => decideGray(c.text, block));
  const n = clean.map((c) => decideGray(c.text, block));
  const nBlocked = clean.filter((_, i) => n[i] === 'block');
  return {
    pTotal: profanity.length,
    nTotal: clean.length,
    pCaught: p.filter((d) => d !== 'allow').length,
    nBlock: nBlocked.length,
    nBlockSim: nBlocked.filter((c) => !exactNow(c.text)).length,
    nMask: n.filter((d) => d === 'mask').length,
    dNBlock: clean.filter((c) => decideD(c.text)).length,
    dPCaught: profanity.filter((c) => decideD(c.text)).length,
  };
};

const pct = (n: number, d: number) => (n / d) * 100;
const f1 = (v: number) => `${v.toFixed(1)}%`;
const stats = (xs: number[]) => {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return `${f1(mean)} (${f1(Math.min(...xs))} ~ ${f1(Math.max(...xs))})`;
};

const main = async () => {
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY가 필요합니다 (.env).');
    process.exit(1);
  }
  const repeatDir = path.join(__dirname, 'repeat');
  const pairs: Array<{ name: string; dev: string; holdout: string }> = [
    {
      name: 'r0 (2차 세트)',
      dev: path.join(__dirname, 'content-filter-gray-dev.json'),
      holdout: path.join(__dirname, 'content-filter-gray-holdout.json'),
    },
    ...(fs.existsSync(repeatDir) ? fs.readdirSync(repeatDir) : [])
      .filter((f) => /^gray-r\d+-dev\.json$/.test(f))
      .sort()
      .map((f) => ({
        name: f.replace('gray-', '').replace('-dev.json', ''),
        dev: path.join(repeatDir, f),
        holdout: path.join(repeatDir, f.replace('-dev.json', '-holdout.json')),
      })),
  ];

  const holdoutOnly = (
    fs.existsSync(repeatDir) ? fs.readdirSync(repeatDir) : []
  )
    .filter((f) => /^gray-h\d+\.json$/.test(f))
    .sort()
    .map((f) => ({
      name: f.replace('gray-', '').replace('.json', ''),
      file: path.join(repeatDir, f),
    }));

  const all = [
    ...pairs.flatMap((p) => [...load(p.dev), ...load(p.holdout)]),
    ...holdoutOnly.flatMap((h) => load(h.file)),
  ];
  await embedMany([
    ...bannedWords.map((w) => w.word),
    ...all.flatMap((c) => [
      ...collectSimilarityCandidates(c.text),
      ...preAllowlistCandidates(c.text),
    ]),
  ]);

  const rows = pairs.map((p) => {
    const dev = load(p.dev);
    const holdout = load(p.holdout);
    const chosen = chooseBlock(dev);
    return {
      name: p.name,
      chosen,
      byRule: measure(holdout, chosen.block),
      byProduction: measure(holdout, PRODUCTION_BLOCK),
    };
  });

  const L: string[] = [];
  L.push('# 회색 구간 반복 측정 결과');
  L.push('');
  L.push(
    `- 세트 ${rows.length}쌍 (각 개발 150 / 홀드아웃 150, 서로 다른 세션에서 따로 작성)`
  );
  L.push(
    `- 지표 대상: 홀드아웃의 욕설 ${rows[0].byRule.pTotal}문장, 정상 대화 ${rows[0].byRule.nTotal}문장 ('숫자 포함 정상' 제외)`
  );
  L.push(
    '- 규칙: 검토 하한 0.55 고정, 차단 하한은 개발 세트에서 "유사도 때문에 차단되는 정상 대화 0건인 가장 낮은 값"'
  );
  L.push('');
  L.push('## 세트별: 개발 세트로 고른 차단 하한 → 홀드아웃 1회 측정');
  L.push('');
  L.push(
    '| 세트 | 고른 차단 하한 | 욕설 탐지 (차단+마스킹) | 정상 대화 차단 | 그중 유사도 때문 | 정상 대화 마스킹(검토) | 종료 시점 D의 정상 대화 차단 |'
  );
  L.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    const m = r.byRule;
    L.push(
      `| ${r.name} | ${r.chosen.block.toFixed(2)}${r.chosen.found ? '' : ' (기준 충족 값 없음)'} | ${f1(pct(m.pCaught, m.pTotal))} (${m.pCaught}/${m.pTotal}) | ${f1(pct(m.nBlock, m.nTotal))} (${m.nBlock}/${m.nTotal}) | ${m.nBlockSim}건 | ${f1(pct(m.nMask, m.nTotal))} (${m.nMask}/${m.nTotal}) | ${f1(pct(m.dNBlock, m.nTotal))} (${m.dNBlock}/${m.nTotal}) |`
    );
  }
  const sum = (
    sel: (m: ReturnType<typeof measure>) => number,
    key: 'byRule' | 'byProduction'
  ) => stats(rows.map((r) => sel(r[key])));
  L.push('');
  L.push('## 요약: 평균 (최소 ~ 최대)');
  L.push('');
  L.push(
    `| 지표 | 종료 시점 D (0.55 단일) | 회색 구간, 세트마다 고른 하한 | 회색 구간, 운영 값 ${PRODUCTION_BLOCK.toFixed(2)} 고정 |`
  );
  L.push('| --- | --- | --- | --- |');
  L.push(
    `| 욕설 탐지 (차단+마스킹) | ${sum((m) => pct(m.dPCaught, m.pTotal), 'byRule')} | ${sum((m) => pct(m.pCaught, m.pTotal), 'byRule')} | ${sum((m) => pct(m.pCaught, m.pTotal), 'byProduction')} |`
  );
  L.push(
    `| 정상 대화 차단 | ${sum((m) => pct(m.dNBlock, m.nTotal), 'byRule')} | ${sum((m) => pct(m.nBlock, m.nTotal), 'byRule')} | ${sum((m) => pct(m.nBlock, m.nTotal), 'byProduction')} |`
  );
  L.push(
    `| 정상 대화 마스킹(검토 대상) | 0% | ${sum((m) => pct(m.nMask, m.nTotal), 'byRule')} | ${sum((m) => pct(m.nMask, m.nTotal), 'byProduction')} |`
  );
  L.push('');
  L.push(
    `고른 차단 하한: ${rows.map((r) => `${r.name} ${r.chosen.block.toFixed(2)}`).join(', ')}`
  );
  L.push('');

  // ---------- 4차: 정확 일치 경계 처리 ----------
  const compare = (cases: Case[]) => {
    const { profanity, clean } = split(cases);
    const before = (c: Case) => decideGray(c.text, PRODUCTION_BLOCK);
    const after = (c: Case) => decideCurrent(c.text, PRODUCTION_BLOCK);
    const n = (arr: Case[], f: (c: Case) => boolean) => arr.filter(f).length;
    return {
      pTotal: profanity.length,
      nTotal: clean.length,
      beforeP: n(profanity, (c) => before(c) !== 'allow'),
      afterP: n(profanity, (c) => after(c) !== 'allow'),
      beforeNBlock: n(clean, (c) => before(c) === 'block'),
      afterNBlock: n(clean, (c) => after(c) === 'block'),
      beforeNMask: n(clean, (c) => before(c) === 'mask'),
      afterNMask: n(clean, (c) => after(c) === 'mask'),
    };
  };
  const row = (name: string, r: ReturnType<typeof compare>) =>
    `| ${name} | ${f1(pct(r.beforeP, r.pTotal))} → ${f1(pct(r.afterP, r.pTotal))} | ${f1(pct(r.beforeNBlock, r.nTotal))} → ${f1(pct(r.afterNBlock, r.nTotal))} | ${f1(pct(r.beforeNMask, r.nTotal))} → ${f1(pct(r.afterNMask, r.nTotal))} |`;
  const header = [
    '| 세트 | 욕설 탐지 (차단+마스킹) | 정상 대화 차단 | 정상 대화 마스킹(검토) |',
    '| --- | --- | --- | --- |',
  ];
  const summaryRow = (label: string, rs: Array<ReturnType<typeof compare>>) =>
    `| ${label} | ${stats(rs.map((r) => pct(r.beforeP, r.pTotal)))} → ${stats(rs.map((r) => pct(r.afterP, r.pTotal)))} | ${stats(rs.map((r) => pct(r.beforeNBlock, r.nTotal)))} → ${stats(rs.map((r) => pct(r.afterNBlock, r.nTotal)))} | ${stats(rs.map((r) => pct(r.beforeNMask, r.nTotal)))} → ${stats(rs.map((r) => pct(r.afterNMask, r.nTotal)))} |`;

  const devRows = pairs.map((p) => ({
    name: p.name,
    r: compare(load(p.holdout)),
  }));
  L.push(
    `## 4차: 정확 일치 경계 처리 + 우회 표기 (3차 방식 → 현재 src, 차단 하한 ${PRODUCTION_BLOCK.toFixed(2)})`
  );
  L.push('');
  L.push('### 개발용 (r0~r4 홀드아웃, 규칙을 만들 때 결과를 본 세트)');
  L.push('');
  L.push(...header);
  devRows.forEach((d) => L.push(row(d.name, d.r)));
  L.push(
    summaryRow(
      '평균 (최소 ~ 최대)',
      devRows.map((d) => d.r)
    )
  );
  L.push('');
  if (holdoutOnly.length > 0) {
    const hRows = holdoutOnly.map((h) => ({
      name: h.name,
      r: compare(load(h.file)),
    }));
    L.push('### 홀드아웃 (h1~, 규칙을 정한 뒤 새 세션에서 작성, 1회 측정)');
    L.push('');
    L.push(...header);
    hRows.forEach((d) => L.push(row(d.name, d.r)));
    L.push(
      summaryRow(
        '평균 (최소 ~ 최대)',
        hRows.map((d) => d.r)
      )
    );
    L.push('');
  }

  const out = L.join('\n');
  console.log(out);
  // 마크다운에서 '~' 두 개 사이 글자가 취소선으로 보이지 않게 이스케이프
  fs.writeFileSync(
    path.join(__dirname, 'content-filter-eval-result.gray-repeat.md'),
    out.replace(/(?<!\\)~/g, '\\~') + '\n'
  );
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
