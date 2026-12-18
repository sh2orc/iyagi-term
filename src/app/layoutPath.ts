// POSIX 절대 경로에서 역슬래시는 이름의 일부다. //로 시작하는 UNC 경로는 예외다.
export function isPosixPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//");
}

/** 경로의 뒤쪽 두 조각만(블록·목록 폭이 좁다). 전체 경로는 툴팁에 있다. */
export function tailPath(path: string): string {
  const parts = path.split(isPosixPath(path) ? "/" : /[\\/]+/).filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}
