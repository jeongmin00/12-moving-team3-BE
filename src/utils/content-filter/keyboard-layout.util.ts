/**
 * 한글 2벌식 자판으로 칠 것을 영문 상태로 친 문자열을 한글로 되돌린다.
 * 예: 'wlfkf' → '지랄', 'qudtls' → '병신'
 * 금칙어 비교용 사본에만 쓰고, 원문·마스킹 위치 계산에는 쓰지 않는다.
 */

const LATIN_TO_JAMO: Readonly<Record<string, string>> = {
  q: 'ㅂ',
  w: 'ㅈ',
  e: 'ㄷ',
  r: 'ㄱ',
  t: 'ㅅ',
  y: 'ㅛ',
  u: 'ㅕ',
  i: 'ㅑ',
  o: 'ㅐ',
  p: 'ㅔ',
  a: 'ㅁ',
  s: 'ㄴ',
  d: 'ㅇ',
  f: 'ㄹ',
  g: 'ㅎ',
  h: 'ㅗ',
  j: 'ㅓ',
  k: 'ㅏ',
  l: 'ㅣ',
  z: 'ㅋ',
  x: 'ㅌ',
  c: 'ㅊ',
  v: 'ㅍ',
  b: 'ㅠ',
  n: 'ㅜ',
  m: 'ㅡ',
  // Shift를 누르면 바뀌는 글자. 나머지 대문자는 소문자와 같다.
  Q: 'ㅃ',
  W: 'ㅉ',
  E: 'ㄸ',
  R: 'ㄲ',
  T: 'ㅆ',
  O: 'ㅒ',
  P: 'ㅖ',
};

const CHO = [...'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'];
const JUNG = [...'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ'];
const JONG = ['', ...'ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ'];

const COMPOUND_VOWEL: Readonly<Record<string, string>> = {
  ㅗㅏ: 'ㅘ',
  ㅗㅐ: 'ㅙ',
  ㅗㅣ: 'ㅚ',
  ㅜㅓ: 'ㅝ',
  ㅜㅔ: 'ㅞ',
  ㅜㅣ: 'ㅟ',
  ㅡㅣ: 'ㅢ',
};
const COMPOUND_FINAL: Readonly<Record<string, string>> = {
  ㄱㅅ: 'ㄳ',
  ㄴㅈ: 'ㄵ',
  ㄴㅎ: 'ㄶ',
  ㄹㄱ: 'ㄺ',
  ㄹㅁ: 'ㄻ',
  ㄹㅂ: 'ㄼ',
  ㄹㅅ: 'ㄽ',
  ㄹㅌ: 'ㄾ',
  ㄹㅍ: 'ㄿ',
  ㄹㅎ: 'ㅀ',
  ㅂㅅ: 'ㅄ',
};

const isVowel = (jamo: string | undefined): jamo is string =>
  jamo != null && JUNG.includes(jamo);
const isConsonant = (jamo: string | undefined): jamo is string =>
  jamo != null && CHO.includes(jamo);

const compose = (cho: string, jung: string, jong: string): string =>
  String.fromCharCode(
    0xac00 +
      (CHO.indexOf(cho) * JUNG.length + JUNG.indexOf(jung)) * JONG.length +
      JONG.indexOf(jong)
  );

/** 자모 나열을 음절로 조합한다. 받침 뒤에 모음이 오면 그 자음은 다음 음절의 초성으로 넘긴다. */
const composeJamo = (jamo: string[]): string => {
  let result = '';
  let i = 0;

  while (i < jamo.length) {
    const cho = jamo[i];
    if (!isConsonant(cho) || !isVowel(jamo[i + 1])) {
      result += cho;
      i += 1;
      continue;
    }

    let jung = jamo[i + 1]!;
    i += 2;
    const compoundVowel = COMPOUND_VOWEL[jung + (jamo[i] ?? '')];
    if (compoundVowel) {
      jung = compoundVowel;
      i += 1;
    }

    let jong = '';
    const first = jamo[i];
    if (isConsonant(first) && JONG.includes(first) && !isVowel(jamo[i + 1])) {
      jong = first;
      i += 1;
      const second = jamo[i];
      const compoundFinal = COMPOUND_FINAL[jong + (second ?? '')];
      if (isConsonant(second) && compoundFinal && !isVowel(jamo[i + 1])) {
        jong = compoundFinal;
        i += 1;
      }
    }

    result += compose(cho, jung, jong);
  }

  return result;
};

/** 영문만으로 된 문자열을 2벌식 자판 기준 한글로 바꾼다. 영문이 아닌 글자는 그대로 둔다. */
export const latinKeystrokesToHangul = (text: string): string =>
  composeJamo(
    [...text].map(
      (char) => LATIN_TO_JAMO[char] ?? LATIN_TO_JAMO[char.toLowerCase()] ?? char
    )
  );
