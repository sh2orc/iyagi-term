import { useCallback, useState } from "react";
import type { Binding } from "../../generated/Binding";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { CliSignIn } from "./CliSignIn";

/** 로그인 안내 끝에 붙는 단추. 통합 관제의 카드처럼 안내 전체가 이미 단추 안이면 넣지 않는다. */
export default function AuthSignIn({ binding }: { binding: Binding }): JSX.Element {
  const [nested, setNested] = useState(true);
  const place = useCallback((node: HTMLElement | null) => { if (node) setNested(!!node.closest("button")); }, []);
  const cli = { runtime: binding.runtime, program: binding.program, installation: "verified" } as DetectedRuntime;
  return <span ref={place}>{!nested && <CliSignIn cli={cli} />}</span>;
}
