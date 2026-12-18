// 같은 표시 이름에만 번호를 붙인다. 사용자가 이미 붙인 번호는 건너뛴다.
export function numberDuplicateLabels(labels: Map<string, string>): Map<string, string> {
  const counts = new Map<string, number>();
  for (const label of labels.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  const reserved = new Set(labels.values());
  const nextNumber = new Map<string, number>();
  for (const [id, label] of labels) {
    if ((counts.get(label) ?? 0) < 2) continue;
    let n = nextNumber.get(label) ?? 1;
    while (reserved.has(`${label} #${n}`)) n += 1;
    const unique = `${label} #${n}`;
    reserved.add(unique);
    nextNumber.set(label, n + 1);
    labels.set(id, unique);
  }
  return labels;
}
