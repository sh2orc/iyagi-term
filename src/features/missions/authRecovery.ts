import type { Binding } from "../../generated/Binding";
import type { Language } from "../../i18n";

// Only for explaining a question. Failure status comes from a recorded run.
export function mentionsSignIn(text: string) {
  return /인증|로그인|auth(?:entication)?\b|auth_required|sign[ -]?in|log[ -]?in/i.test(text);
}

const hints = {
  ko: {
    codex: "터미널에서 `codex login status`로 ChatGPT 구독 로그인을 확인하세요. 이미 로그인했다면 앱과 터미널의 CODEX_HOME(기본 ~/.codex)이 같은지 확인하세요.",
    claude: "터미널에서 `claude`를 실행하고 /login으로 로그인한 뒤 다시 시도하세요.",
    apiKey: "이 실행은 API 키를 사용합니다. 모델 연결에 등록된 키를 확인한 뒤 다시 시도하세요.",
    token: "모델 연결에 등록된 구독 토큰이 유효한지 확인한 뒤 다시 시도하세요.",
    integration: (name: string) => `설정 → 연동 → ${name}에서 API 키를 확인한 뒤 다시 시도하세요.`,
    local: "로컬 모델 서버의 접속 권한을 확인한 뒤 다시 시도하세요.",
    custom: "CLI의 사용자 지정 인증 설정을 확인한 뒤 다시 시도하세요.",
    unknown: "모델 연결의 인증 방식을 확인하세요. API 키나 토큰을 사용한다면 등록된 값을 확인한 뒤 다시 시도하세요.",
  },
  en: {
    codex: "Check your ChatGPT sign-in with `codex login status`. If signed in, verify that the app and terminal share CODEX_HOME (default ~/.codex).",
    claude: "Start `claude` in a terminal, sign in with /login and retry.",
    apiKey: "This run uses an API key. Check the key saved for the model connection, then retry.",
    token: "Check that the subscription token saved for the model connection is valid, then retry.",
    integration: (name: string) => `Check the API key under Settings → Integrations → ${name}, then retry.`,
    local: "Check your access to the local model server, then retry.",
    custom: "Check the CLI’s custom authentication settings, then retry.",
    unknown: "Check how the model connection authenticates. If it uses an API key or token, verify the saved credential and retry.",
  },
};

export function authRecoveryHint(binding: Binding | null, language: Language): string {
  const copy = hints[language];
  if (!binding) return copy.unknown;
  switch (binding.auth_route) {
    case "api_key": return copy.apiKey;
    case "local": return copy.local;
    case "custom": return copy.custom;
    case "subscription":
      // 저장된 연결과 앱 연동 키가 CLI 로그인보다 우선한다.
      if (binding.credential_ref) return binding.provider_id === "zai-coding-plan" ? copy.apiKey : copy.token;
      if (binding.runtime === "codex") return copy.codex;
      if (binding.runtime === "claude") {
        if (binding.provider_id === "anthropic") return copy.claude;
        if (binding.provider_id === "zai-coding-plan") return copy.integration("Z.ai Coding Plan");
        if (binding.provider_id === "minimax-m-plan") return copy.integration("MiniMax M Plan");
      }
  }
  return copy.unknown;
}
