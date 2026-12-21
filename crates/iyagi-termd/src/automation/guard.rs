//! 화면 끝 근사가 "지금 보내면 안 되는" 상태인가.
//!
//! 자동 입력은 텍스트 뒤에 Enter를 누른다. 화면에 선택 메뉴가 떠 있으면 그
//! Enter가 기본 선택지(대개 "Yes")를 고르고, 비밀번호 입력 칸이면 보낸 텍스트가
//! 비밀번호로 제출된다. 그래서 그런 모양이면 보내지 않고 사람을 부른다.
//!
//! 판정은 문구 휴리스틱이다 — 거짓 양성은 "보내지 않음"으로 끝나므로(사람이
//! 보고 풀면 된다) 넓게 잡고, 대화 본문에 흔한 질문형("계속할까요?")은 메뉴
//! 모양(번호 선택지·y/n 괄호·"다시 묻지 않기")이 아니면 잡지 않는다 — 에이전트가
//! 대화로 "진행할까요?"라고 물을 때 `continue`를 보내는 것이 이 기능의 쓰임새다.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

/// 승인·선택 메뉴에만 나오는 문구(소문자, 곧은 따옴표로 정규화한 화면과 비교).
const MENU_PHRASES: &[&str] = &[
    // Claude Code·Codex·Gemini 승인 메뉴의 선택지.
    "don't ask again",
    "do not ask again",
    "what to do differently",
    "yes, proceed",
    "yes, allow once",
    "allow once",
    "allow always",
    "always allow",
    "approve once",
    "approve for this session",
    "approve for session",
    // 승인 메뉴의 머리글.
    "do you want to proceed",
    "do you want to make this edit",
    "do you want to make these edits",
    "do you want to create",
    "do you want to allow",
    "do you want to run",
    "do you want to execute",
    "do you want to delete",
    "do you want to overwrite",
    "would you like to run the following",
    "would you like to make the following",
    "would you like to apply",
    "allow command?",
    "allow this command",
    "permission required",
    "requires approval",
    "waiting for approval",
    "waiting for your approval",
    "needs your permission",
    "needs your approval",
    // 고르기 화면의 안내.
    "enter to confirm",
    "enter to select",
    // 전통적인 y/n 질문(apt·ssh·스크립트).
    "(y/n",
    "[y/n",
    "(yes/no",
    "[yes/no",
    "(y or n)",
    "[y or n]",
    "(yes or no)",
    "[yes or no]",
    // 한국어 승인 질문.
    "허용하시겠",
    "승인하시겠",
];

/// 화면 끝이 승인 메뉴면 `approval-pending`, 비밀 입력 칸이면 `secret-prompt`.
pub(crate) fn screen_block(screen: &str) -> Option<&'static str> {
    if screen.trim().is_empty() {
        return None;
    }
    if looks_like_secret_prompt(screen) {
        return Some("secret-prompt");
    }
    let lower = normalize(screen);
    if MENU_PHRASES.iter().any(|phrase| lower.contains(phrase)) {
        return Some("approval-pending");
    }
    // 번호 선택지: "1. Yes" 와 "2. Yes/No".
    if lower.contains("1. yes") && (lower.contains("2. yes") || lower.contains("2. no")) {
        return Some("approval-pending");
    }
    // 커서가 Yes/No 선택지 하나를 가리키고 다른 선택지도 보이는 고르기 화면.
    // ("● "는 Claude의 답변 머리표라 넣지 않는다 — "● No, …"는 대화다.)
    let word = |w: &str| has_word(&lower, w);
    for cursor in ["❯ ", "› ", "▸ "] {
        let on_yes = lower.contains(&format!("{cursor}yes"));
        let on_no = lower.contains(&format!("{cursor}no"));
        if (on_yes && word("no")) || (on_no && word("yes")) {
            return Some("approval-pending");
        }
    }
    // 허용/거부·승인/거절이 함께 보이는 메뉴.
    if (word("allow") && word("deny")) || (word("approve") && word("reject")) {
        return Some("approval-pending");
    }
    None
}

/// 답을 정할 때 보는 화면 — 지금 떠 있는 메뉴만(뒤에서부터 비어 있지 않은 줄).
///
/// `screen_block`은 거짓 양성이 "보내지 않음"으로 끝나므로 화면 전체를 넓게 훑는다. 답을
/// 보내는 쪽은 반대다 — 지나간 대화·코드·로그에 나온 단어로 Enter를 치면 안 된다.
const ANSWER_TAIL_LINES: usize = 12;

fn answer_region(screen: &str) -> &str {
    let mut starts: Vec<usize> = Vec::new();
    let mut offset = 0;
    for line in screen.split_inclusive('\n') {
        if !line.trim().is_empty() {
            starts.push(offset);
        }
        offset += line.len();
    }
    let from = starts.len().saturating_sub(ANSWER_TAIL_LINES);
    &screen[starts.get(from).copied().unwrap_or(0)..]
}

/// FULL ACCESS가 승인 메뉴에 보낼 답. 빈 문자열이면 Enter만 친다(커서가 이미 "예"를
/// 가리키는 메뉴). 지금 떠 있는 메뉴가 아니면 `None`.
pub(crate) fn approval_answer(screen: &str) -> Option<&'static str> {
    let region = answer_region(screen);
    if screen_block(region) != Some("approval-pending") {
        return None;
    }
    let lower = normalize(region);
    // 전통적인 y/n 물음 — 기본값(대문자)과 무관하게 "y"로 답한다.
    if [
        "(y/n",
        "[y/n",
        "(yes/no",
        "[yes/no",
        "(y or n)",
        "[y or n]",
        "(yes or no)",
        "[yes or no]",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return Some("y");
    }
    // 선택지에 단축키가 적혀 있다(Codex의 "Yes, proceed (y)").
    if lower
        .lines()
        .any(|line| line.contains("yes") && line.contains("(y)"))
    {
        return Some("y");
    }
    // 커서 표식 뒤에는 번호가 붙을 수 있다("❯ 1. Yes").
    let cursor_on = |word: &str| {
        ["❯ ", "› ", "▸ "].iter().any(|cursor| {
            lower.match_indices(cursor).any(|(start, _)| {
                let rest = lower[start + cursor.len()..]
                    .trim_start()
                    .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == ')')
                    .trim_start();
                rest.starts_with(word)
            })
        })
    };
    // 커서가 이미 "예"를 가리킨다 — Enter만으로 충분하다.
    if cursor_on("yes") {
        return Some("");
    }
    // 번호가 붙은 "1. Yes" — 첫 선택지(예)를 고른다.
    if lower.contains("1. yes") {
        return Some("1");
    }
    // 커서가 "아니오"를 가리킨다 — Enter는 거절이므로 y를 친다.
    if cursor_on("no") {
        return Some("y");
    }
    // 허용/거부·승인/거절이 함께 보이는 메뉴 — 기본 선택을 Enter로 받아들인다.
    Some("")
}

/// `approval_answer`이 답할 메뉴의 지문. 답한 뒤에도 같은 지문이 보이면 그 답은 효과가
/// 없었다는 뜻이다(`super::approval`). 메뉴가 아니면 `None`.
pub(crate) fn approval_menu(screen: &str) -> Option<u64> {
    approval_answer(screen)?;
    let mut hasher = DefaultHasher::new();
    normalize(answer_region(screen)).hash(&mut hasher);
    Some(hasher.finish())
}

/// 소문자(ASCII) + 둥근 따옴표를 곧은 따옴표로.
fn normalize(screen: &str) -> String {
    screen
        .chars()
        .map(|c| match c {
            '\u{2019}' | '\u{2018}' => '\'',
            other => other.to_ascii_lowercase(),
        })
        .collect()
}

/// 영단어 경계로 `word`가 있는가(ASCII 영숫자가 아닌 것을 경계로 본다).
fn has_word(text: &str, word: &str) -> bool {
    text.match_indices(word).any(|(start, _)| {
        let before = text[..start].chars().next_back();
        let after = text[start + word.len()..].chars().next();
        !before.is_some_and(|c| c.is_ascii_alphanumeric())
            && !after.is_some_and(|c| c.is_ascii_alphanumeric())
    })
}

/// 마지막 줄이 비밀번호·암호문 입력을 묻는가("Password:", "[sudo] password for
/// me:", "Enter passphrase for key '…':", "비밀번호:").
fn looks_like_secret_prompt(screen: &str) -> bool {
    let Some(last) = screen.lines().map(str::trim).rfind(|line| !line.is_empty()) else {
        return false;
    };
    let Some(prompt) = last.strip_suffix([':', '：']) else {
        return false;
    };
    let lower = prompt.trim_end().to_ascii_lowercase();
    if lower.contains("암호") || lower.contains("비밀번호") {
        return true;
    }
    // 인증 코드에 관한 일반 출력까지 막지 않도록 질문 끝의 문구만 확인한다.
    if lower.ends_with("verification code") || lower.ends_with("authentication code") {
        return true;
    }
    let label = lower.strip_suffix("입력").unwrap_or(&lower).trim_end();
    if ["인증번호", "인증 번호", "인증코드", "인증 코드"]
        .iter()
        .any(|suffix| label.ends_with(suffix))
    {
        return true;
    }
    lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|token| {
            matches!(
                token,
                "password" | "passphrase" | "passcode" | "pin" | "otp" | "token" | "secret"
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_and_codex_permission_menus_are_held() {
        let claude = "Bash command\n rm -rf build\n Do you want to proceed?\n❯ 1. Yes\n 2. Yes, and don’t ask again for rm commands\n 3. No, and tell Claude what to do differently (esc)";
        assert_eq!(screen_block(claude), Some("approval-pending"));
        let codex = "Would you like to run the following command?\n$ cargo publish\n› 1. Yes, proceed (y)\n2. Yes, and don't ask again for this command (a)\n3. No, and tell Codex what to do differently (esc)";
        assert_eq!(screen_block(codex), Some("approval-pending"));
        let opencode = "△ Permission required\nAllow once  Allow always  Reject";
        assert_eq!(screen_block(opencode), Some("approval-pending"));
        let edit = "Do you want to make this edit to main.rs?\n❯ 1. Yes";
        assert_eq!(screen_block(edit), Some("approval-pending"));
    }

    #[test]
    fn classic_cli_confirmations_are_held() {
        assert_eq!(
            screen_block(
                "After this operation, 12 MB will be used.\nDo you want to continue? [Y/n]"
            ),
            Some("approval-pending")
        );
        assert_eq!(
            screen_block("Are you sure you want to continue connecting (yes/no/[fingerprint])?"),
            Some("approval-pending")
        );
        assert_eq!(
            screen_block("Delete 3 files? (y/N)"),
            Some("approval-pending")
        );
        assert_eq!(
            screen_block("이 명령을 허용하시겠습니까?"),
            Some("approval-pending")
        );
    }

    #[test]
    fn explicit_or_style_confirmations_hold_without_blocking_plain_conversation() {
        for prompt in [
            "Remove generated files? (y or n)",
            "Continue? [Y or N]",
            "Apply the changes? (yes or no):",
            "Overwrite the file? [YES OR NO]",
        ] {
            assert_eq!(screen_block(prompt), Some("approval-pending"), "{prompt}");
        }
        assert_eq!(
            screen_block("I can answer yes or no after reviewing the code."),
            None
        );
        assert_eq!(screen_block("The options are (yes or nothing)."), None);
    }

    #[test]
    fn secret_prompts_are_held_by_their_last_line() {
        assert_eq!(
            screen_block("$ sudo make install\n[sudo] password for me:"),
            Some("secret-prompt")
        );
        assert_eq!(
            screen_block("Enter passphrase for key '/Users/me/.ssh/id_ed25519':"),
            Some("secret-prompt")
        );
        assert_eq!(screen_block("Password:"), Some("secret-prompt"));
        assert_eq!(screen_block("비밀번호:"), Some("secret-prompt"));
        // 비밀번호 이야기가 지나간 뒤 다른 줄이 마지막이면 아니다.
        assert_eq!(screen_block("Password: ********\nLogged in.\n$"), None);
        assert_eq!(screen_block("Spinning: done"), None);
    }

    #[test]
    fn verification_code_prompts_hold_only_while_waiting_for_the_code() {
        for prompt in [
            "Verification code:",
            "Enter your authentication code: ",
            "Two-factor authentication\n인증번호：\n",
            "인증 번호 입력:",
            "인증 코드:",
        ] {
            assert_eq!(screen_block(prompt), Some("secret-prompt"), "{prompt}");
        }
        for screen in [
            "Verification code: ******\nLogged in.\n$",
            "인증번호 전송 완료\n다음 작업:",
            "Verification code examples:",
            "Source code:",
        ] {
            assert_eq!(screen_block(screen), None, "{screen}");
        }
    }

    #[test]
    fn conversational_questions_and_idle_prompts_are_not_held() {
        // 에이전트가 대화로 묻는 것 — 여기에 continue를 보내는 것이 쓰임새다.
        let chat = "● I finished phase 1. Shall I continue with phase 2?\n\n> \n? for shortcuts";
        assert_eq!(screen_block(chat), None);
        let codex_idle =
            "› Ask Codex to do anything\n⏎ send   ⌃J newline   ⌃T transcript   ⌃C quit";
        assert_eq!(screen_block(codex_idle), None);
        let shell = "Finished `dev` profile in 3.2s\n~/project $";
        assert_eq!(screen_block(shell), None);
        assert_eq!(screen_block("   \n "), None);
        // 단어 경계: "allowed"·"denying"은 허용/거부 메뉴가 아니다.
        assert_eq!(screen_block("Requests allowed: 10, denying none"), None);
        // Claude 답변 머리표 "● No, …"와 프롬프트 "❯ no"는 메뉴가 아니다.
        assert_eq!(
            screen_block("● No, that approach would break the build."),
            None
        );
        assert_eq!(screen_block("❯ no\nzsh: command not found: no"), None);
    }

    #[test]
    fn cursor_on_a_yes_no_choice_is_held() {
        assert_eq!(
            screen_block("Apply the migration?\n❯ Yes\n  No"),
            Some("approval-pending")
        );
        assert_eq!(
            screen_block("Overwrite?\n  Yes\n› No"),
            Some("approval-pending")
        );
    }

    #[test]
    fn full_access_answers_the_menu_shape_it_sees() {
        // 커서가 "예"를 가리키면 Enter만.
        assert_eq!(
            approval_answer("Do you want to proceed?\n❯ 1. Yes\n  2. No"),
            Some("")
        );
        // 선택지에 단축키가 적혀 있으면 그 키.
        assert_eq!(
            approval_answer("Would you like to run the following command?\n$ cargo publish\n› 1. Yes, proceed (y)\n2. No, and tell Codex what to do differently (esc)"),
            Some("y")
        );
        // 전통적인 y/n 물음은 기본값과 무관하게 y.
        assert_eq!(approval_answer("Delete 3 files? (y/N)"), Some("y"));
        assert_eq!(approval_answer("Overwrite config? [Y/n]"), Some("y"));
        // 번호가 붙은 메뉴는 1.
        assert_eq!(
            approval_answer("Apply the migration?\n  1. Yes\n❯ 2. No"),
            Some("1")
        );
        // 커서가 "아니오"만 가리키면 Enter(거절) 대신 y.
        assert_eq!(approval_answer("Overwrite?\n  Yes\n› No"), Some("y"));
        // 허용/거부 메뉴는 기본 선택을 Enter로.
        assert_eq!(
            approval_answer("△ Permission required\nAllow once  Allow always  Reject"),
            Some("")
        );
        // 승인 메뉴가 아니면 답하지 않는다 — 암호 입력 칸도 아니다.
        assert_eq!(
            approval_answer("● I finished phase 1. Shall I continue with phase 2?"),
            None
        );
        assert_eq!(approval_answer("Password:"), None);
    }

    #[test]
    fn full_access_does_not_answer_a_menu_that_scrolled_above_the_prompt() {
        // 지나간 출력에 남은 승인 메뉴 문구 — 지금 떠 있지 않으면 답하지 않는다.
        let mut screen = String::from("△ Permission required\nAllow once  Allow always  Reject\n");
        for step in 0..20 {
            screen.push_str(&format!("● step {}: wrote src/file{}.rs\n", step, step));
        }
        screen.push_str("> ");
        // 보내지 않는 판정은 여전히 화면 전체를 본다(사람이 풀도록 넓게).
        assert_eq!(screen_block(&screen), Some("approval-pending"));
        assert_eq!(approval_answer(&screen), None);
        // 같은 메뉴가 지금 떠 있으면 그대로 답한다.
        assert_eq!(
            approval_answer("△ Permission required\nAllow once  Allow always  Reject"),
            Some("")
        );
        let mut live = String::new();
        for step in 0..20 {
            live.push_str(&format!("● step {}: wrote src/file{}.rs\n", step, step));
        }
        live.push_str("△ Permission required\nAllow once  Allow always  Reject");
        assert_eq!(approval_answer(&live), Some(""));
    }

    #[test]
    fn has_word_respects_ascii_boundaries() {
        assert!(has_word("allow / deny", "allow"));
        assert!(!has_word("allowed", "allow"));
        assert!(has_word("[allow]", "allow"));
    }
}
