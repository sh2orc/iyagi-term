/**
 * 두 배치 문자열의 내용이 같은지 본다. 데몬은 보관본을 저장할 때 객체 키를 정렬하므로(serde_json),
 * 창별 환경 변수처럼 입력 순서를 따르는 객체는 내용이 같아도 문자열이 달라진다. 탭 같은 배열의 순서는 내용이다.
 */
export function sameLayout(a: string, b: string): boolean {
  if (a === b) return true;
  const sorted = (_key: string, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)) : value;
  return JSON.stringify(JSON.parse(a), sorted) === JSON.stringify(JSON.parse(b), sorted);
}
