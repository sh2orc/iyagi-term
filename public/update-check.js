const endpoint = "https://api.github.com/repos/sh2orc/iyagi-term/releases/latest";

function language() {
  try {
    const saved = JSON.parse(localStorage.getItem("iyagi.language.v1"))?.state?.language;
    if (saved === "ko" || saved === "en") return saved;
  } catch {
    // Storage can be unavailable even when the release API is reachable.
  }
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
  return preferred.map(tag => tag.split("-")[0].toLowerCase()).find(lang => lang === "ko" || lang === "en") ?? "en";
}

// GitHub's latest release is stable. A local prerelease sorts below the same stable version.
function compare(current, latest) {
  const installed = current.split("+")[0];
  const parts = installed.split("-")[0].split(".").map(Number);
  const target = latest.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (target[i] !== parts[i]) return target[i] - parts[i];
  }
  return installed.includes("-") ? 1 : 0;
}

const lang = language();
const text = (ko, en) => lang === "ko" ? ko : en;
const current = new URLSearchParams(location.search).get("version") ?? "";
const button = document.getElementById("check");
const latest = document.getElementById("latest");
const result = document.getElementById("result");
document.documentElement.lang = lang;
document.getElementById("current-label").textContent = text("현재 버전", "Current version");
document.getElementById("current").textContent = current;
document.getElementById("latest-label").textContent = text("최신 정식 버전", "Latest stable version");
document.getElementById("notice").textContent = text(
  "GitHub에서 전체 플랫폼 기준으로 확인합니다. 설치 파일은 운영체제별로 다를 수 있으며 자동으로 다운로드하거나 설치하지 않습니다.",
  "Checks GitHub across all platforms. Installer availability varies by OS. Nothing is downloaded or installed automatically."
);
button.textContent = text("업데이트 확인", "Check for updates");

button.addEventListener("click", async () => {
  if (button.disabled) return;
  button.disabled = true;
  latest.textContent = "—";
  result.textContent = text("확인 중…", "Checking…");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(endpoint, {
      signal: controller.signal, credentials: "omit", referrerPolicy: "no-referrer",
      cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      result.textContent = text(
        `GitHub에서 버전을 확인할 수 없습니다 (HTTP ${response.status}). 잠시 후 다시 시도하세요.`,
        `GitHub could not provide the release (HTTP ${response.status}). Try again later.`
      );
      return;
    }
    const release = await response.json();
    const tag = typeof release?.tag_name === "string" && release.tag_name.match(/^v?(\d+\.\d+\.\d+)$/);
    if (!tag || release.draft || release.prerelease) {
      result.textContent = text("정식 릴리스 정보를 읽을 수 없습니다.", "Could not read the stable release version.");
      return;
    }
    latest.textContent = tag[1];
    const diff = compare(current, tag[1]);
    result.textContent = diff > 0
      ? text("새 버전이 있습니다.", "A newer release is available.")
      : diff === 0
        ? text("최신 버전을 사용 중입니다.", "You’re up to date.")
        : text("현재 버전이 최신 정식 버전보다 높습니다.", "Your version is ahead of the latest release.");
  } catch {
    result.textContent = text(
      "GitHub에 연결하지 못했습니다. 네트워크를 확인하고 잠시 후 다시 시도하세요.",
      "Could not reach GitHub. Check your connection and try again later."
    );
  } finally {
    clearTimeout(timeout);
    button.disabled = false;
    button.textContent = text("다시 확인", "Check again");
  }
});
