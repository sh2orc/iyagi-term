//! FULL ACCESS 승인 메뉴 자동 응답이 효과가 없을 때의 간격과 알림.
//!
//! 2026-12-19에 한 터미널의 승인 메뉴가 9시간 20분 동안 지워지지 않은 채 규칙이 3초마다
//! 11,177번 답했다 — 전부 `sent`로 적혔고 경고는 한 줄도 없었다. 답한 뒤에도 같은 메뉴가
//! 그대로 남아 있으면 그 답은 효과가 없었다는 뜻이다. 같은 메뉴에는 간격을 늘려 답하고,
//! 몇 번을 답해도 남아 있으면 사람이 봐야 하는 보류(`approval-pending`)로 한 번 알린다.
//! 메뉴가 바뀌거나 사라졌다가 다시 뜨면 다시 첫 답부터 센다 — 차례로 뜨는 비슷한 확인은
//! 느리지 않는다.

/// 같은 메뉴에 n번째 답을 보낸 뒤 다음 답까지의 대기. 첫 답 뒤에는 쿨다운만 기다리고,
/// 그 뒤로 10초·30초, 넷째부터는 60초씩이다.
const BACKOFF_MS: [u64; 4] = [0, 10_000, 30_000, 60_000];

/// 같은 메뉴에 이만큼 답했는데도 남아 있으면 보류로 알린다.
pub(crate) const STUCK_AFTER: u32 = 3;

/// 이 대상이 마지막으로 답한 승인 메뉴의 지문과, 그 메뉴에 보낸 답의 수.
#[derive(Debug, Default)]
pub(crate) struct AnsweredMenu {
    fingerprint: Option<u64>,
    answers: u32,
    answered_at: u64,
    /// 이 메뉴가 멈춘 것으로 이미 알렸는가 — 메뉴마다 한 번만.
    notified: bool,
}

impl AnsweredMenu {
    /// 지금 보이는 메뉴가 마지막으로 답한 것 그대로인가.
    pub(crate) fn unchanged(&self, menu: Option<u64>) -> bool {
        menu.is_some() && menu == self.fingerprint
    }

    /// 같은 메뉴에 또 답할 차례인가.
    pub(crate) fn may_answer_again(&self, now: u64) -> bool {
        let nth = self.answers.saturating_sub(1) as usize;
        now.saturating_sub(self.answered_at) >= BACKOFF_MS[nth.min(BACKOFF_MS.len() - 1)]
    }

    /// 답을 보냈다고 적는다. 다른 메뉴였으면 거기서 다시 센다.
    pub(crate) fn answered(&mut self, menu: Option<u64>, now: u64) {
        self.answers = if menu == self.fingerprint {
            self.answers.saturating_add(1)
        } else {
            self.notified = false;
            1
        };
        self.fingerprint = menu;
        self.answered_at = now;
    }

    /// 메뉴가 사라졌다 — 지난 답은 효과가 있었다. 같은 글의 다음 메뉴는 첫 답부터 센다.
    pub(crate) fn cleared(&mut self) {
        *self = Self::default();
    }

    /// 답이 효과가 없다는 것이 분명한가 — 같은 메뉴에 [`STUCK_AFTER`]번 답했다.
    pub(crate) fn stuck(&self) -> bool {
        self.answers >= STUCK_AFTER
    }

    /// 멈춘 메뉴를 알린다고 적고, 이번이 그 메뉴의 첫 알림인가를 돌려준다.
    pub(crate) fn note_stuck(&mut self) -> bool {
        if self.notified {
            return false;
        }
        self.notified = true;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_menu_waits_ten_then_thirty_then_sixty_seconds() {
        let mut menu = AnsweredMenu::default();
        assert!(!menu.unchanged(Some(1)), "아직 답하지 않은 메뉴");
        menu.answered(Some(1), 1_000);
        assert!(menu.unchanged(Some(1)));
        assert!(
            menu.may_answer_again(1_000),
            "첫 답 뒤에는 대기가 없다(쿨다운만)"
        );
        menu.answered(Some(1), 4_000);
        assert!(!menu.may_answer_again(13_999));
        assert!(menu.may_answer_again(14_000));
        menu.answered(Some(1), 14_000);
        assert!(!menu.may_answer_again(43_999));
        assert!(menu.may_answer_again(44_000));
        menu.answered(Some(1), 44_000);
        assert!(!menu.may_answer_again(103_999));
        assert!(menu.may_answer_again(104_000));
    }

    #[test]
    fn a_new_menu_starts_over_and_only_a_persistent_one_is_stuck() {
        let mut menu = AnsweredMenu::default();
        menu.answered(Some(1), 1_000);
        menu.answered(Some(1), 2_000);
        menu.answered(Some(1), 12_000);
        assert!(menu.stuck());
        assert!(menu.note_stuck(), "첫 알림");
        assert!(!menu.note_stuck(), "같은 메뉴에는 한 번만");
        assert!(!menu.unchanged(Some(2)), "다른 메뉴");
        assert!(!menu.unchanged(None), "메뉴가 사라졌다");
        menu.answered(Some(2), 13_000);
        assert!(!menu.stuck());
        assert!(menu.unchanged(Some(2)));
        assert!(
            menu.may_answer_again(13_001),
            "새 메뉴의 첫 답 뒤에는 대기가 없다"
        );
        menu.answered(Some(2), 14_000);
        menu.answered(Some(2), 24_000);
        assert!(menu.stuck());
        assert!(menu.note_stuck(), "다른 메뉴는 따로 한 번 알린다");
        assert!(!menu.note_stuck(), "두 번째 메뉴도 한 번만");
    }

    #[test]
    fn a_menu_that_went_away_and_came_back_is_a_new_menu() {
        let mut menu = AnsweredMenu::default();
        menu.answered(Some(1), 1_000);
        menu.answered(Some(1), 2_000);
        menu.answered(Some(1), 12_000);
        menu.cleared();
        assert!(
            !menu.unchanged(Some(1)),
            "사라졌다가 다시 뜬 같은 글은 새 메뉴"
        );
        assert!(!menu.stuck());
        menu.answered(Some(1), 13_000);
        assert!(!menu.stuck());
        assert!(menu.may_answer_again(13_001));
    }
}
