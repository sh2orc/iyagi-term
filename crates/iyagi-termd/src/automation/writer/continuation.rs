//! Per-target working memory. Keep offsets into the existing session ring,
//! never another copy of the terminal log. Only completed writes advance it.
use super::supervisor::{Observation, Report};
use super::{mask_secrets, screen_digest, ComposeInput, MASKED, SCREEN_CHARS};
use std::sync::Arc;
use term_contracts::automation::AutomationWorkOutcome as Outcome;

const KEEP: usize = 24;
const HISTORY_CHARS: usize = 3_000;

#[derive(Clone)]
pub(crate) struct Sent {
    pub text: Arc<str>,
    pub(super) preview: Arc<str>,
    pub cursor: Option<u64>,
    pub submitted: bool,
    pub task: String,
    pub outcome: Outcome,
    pub failure: Option<u64>,
}

impl Sent {
    pub(crate) fn can_evaluate(&self) -> bool {
        self.submitted && self.cursor.is_some()
    }
}

pub(crate) fn remember_sent(
    sent: &mut Vec<Sent>,
    text: &str,
    cursor: Option<u64>,
    submitted: bool,
) {
    let text = mask_secrets(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    sent.push(Sent {
        preview: super::supervisor::summary(&text).into(),
        text: text.into(),
        cursor,
        submitted,
        task: String::new(),
        outcome: Outcome::Unknown,
        failure: None,
    });
    if sent.len() > KEEP {
        sent.remove(0);
    }
}

// Normalize prose, keeping names, flags, numbers and paths distinct. Avoid
// fuzzy edit distance: two long instructions can differ only in the target.
fn intent(text: &str) -> String {
    let mut words = text
        .split_whitespace()
        .map(|s| {
            s.trim_matches(['"', '\'', '`', '*', ',', '!', '?', '。'])
                .trim_end_matches('.')
        })
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.contains(['/', '.', '_', '=', '-']) || s.chars().any(|c| c.is_ascii_digit()) {
                s.to_string()
            } else {
                s.to_lowercase()
            }
        })
        .skip_while(|w| matches!(w.as_str(), "now" | "then" | "다음으로" | "이제" | "먼저"))
        .filter(|w| !matches!(w.as_str(), "please" | "the" | "again" | "다시" | "한번"))
        .collect::<Vec<_>>();
    // Only normalize action words in verb position.
    if let Some(first) = words.first_mut() {
        match first.as_str() {
            "verify" => *first = "check".into(),
            "execute" | "rerun" => *first = "run".into(),
            "resolve" => *first = "fix".into(),
            _ => {}
        }
    }
    let mut key = words.join(" ");
    for ending in [
        "해 주세요",
        "해주세요",
        "해 줘",
        "해줘",
        "하세요",
        "해라",
        "해",
    ] {
        if let Some(base) = key.strip_suffix(ending) {
            key = base.to_owned();
            break;
        }
    }
    for (ending, verb) in [
        (" 고쳐 줘", " 수정"),
        (" 고쳐줘", " 수정"),
        (" 고쳐 주세요", " 수정"),
        (" 고쳐주세요", " 수정"),
        (" 실행시켜줘", " 실행"),
    ] {
        if let Some(base) = key.strip_suffix(ending) {
            return format!("{base}{verb}");
        }
    }
    key
}

// Only compare variations of recognizable prose in review history. Avoid
// reordering arguments or dropping qualifiers on a terminal command.
pub(crate) fn review_key(text: &str) -> Option<String> {
    if text.contains([
        '\n', '\r', ';', '|', '$', '&', '<', '>', '\\', '=', '"', '\'', '\x60',
    ]) || text.split_whitespace().any(|word| word.starts_with('-'))
    {
        return None;
    }
    let key = intent(text);
    let prose = [
        "check ",
        "fix ",
        "review ",
        "inspect ",
        "implement ",
        "update ",
        "add ",
    ]
    .iter()
    .any(|verb| key.starts_with(verb))
        || [
            " 확인", " 수정", " 검토", " 구현", " 추가", " 개선", " 검증", " 실행",
        ]
        .iter()
        .any(|verb| key.ends_with(verb));
    prose.then_some(key)
}

fn equivalent(a: &str, b: &str) -> bool {
    let a = intent(a);
    let b = intent(b);
    if a == b {
        return true;
    }
    // Compare prose with reordered modifiers. Keep the action, identifiers,
    // paths, negations, flags and numbers intact.
    let words = |s: &str| {
        let mut tokens: Vec<_> = s
            .split_whitespace()
            .filter(|word| !matches!(*word, "a" | "an" | "for" | "of" | "on" | "관련" | "대한"))
            .map(str::to_owned)
            .collect();
        if tokens.len() >= 4
            && matches!(tokens[0].as_str(), "check" | "inspect" | "review" | "fix")
            && !tokens.iter().any(|w| {
                matches!(
                    w.as_str(),
                    "from"
                        | "to"
                        | "into"
                        | "before"
                        | "after"
                        | "not"
                        | "without"
                        | "except"
                        | "instead"
                )
            })
            && !s.contains(['/', '-', '=', '>', '<', '|', '\\'])
            && !s.chars().any(|c| c.is_ascii_digit())
        {
            tokens[1..].sort();
        }
        tokens
    };
    words(&a) == words(&b)
}

fn check_action(key: &str) -> bool {
    ["check ", "test ", "run tests ", "cargo test ", "npm test "]
        .iter()
        .any(|prefix| key.starts_with(prefix))
        || [" 확인", " 검증", " 테스트", " 테스트 실행"]
            .iter()
            .any(|s| key.ends_with(s))
}

// A model may reuse an overly broad task name for different files or flags.
// Only let it resolve a paraphrase if concrete targets do not contradict it.
fn same_task(item: &Sent, task: &str, text: &str) -> bool {
    if task.is_empty() || item.task.is_empty() || !equivalent(&item.task, task) {
        return false;
    }
    let identifiers = |s: &str| {
        intent(s)
            .split_whitespace()
            .filter(|word| {
                word.contains(['/', '.', '_', '='])
                    || word.starts_with('-')
                    || word.chars().any(|c| c.is_ascii_digit())
            })
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let old = identifiers(&item.text);
    let new = identifiers(text);
    old.is_empty() || new.is_empty() || old == new
}

fn related_change(check: &str, change: &str) -> bool {
    let change = intent(change);
    let changed = [
        "fix ",
        "update ",
        "implement ",
        "add ",
        "correct ",
        "change ",
    ]
    .iter()
    .any(|verb| change.starts_with(verb))
        || [" 수정", " 변경", " 추가", " 구현"]
            .iter()
            .any(|verb| change.ends_with(verb));
    changed
        && check.split_whitespace().any(|word| {
            let word = word.trim_end_matches(['을', '를', '의']);
            word.chars().count() >= 2
                && !matches!(
                    word,
                    "check"
                        | "run"
                        | "test"
                        | "tests"
                        | "cargo"
                        | "npm"
                        | "for"
                        | "with"
                        | "확인"
                        | "검증"
                        | "테스트"
                        | "실행"
                )
                && change
                    .split_whitespace()
                    .any(|w| w.trim_end_matches(['을', '를', '의']) == word)
        })
}

pub(super) fn correction(text: &str, sent: &[Sent], report: &Report) -> Option<&'static str> {
    let key = intent(text);
    let same = |item: &Sent| equivalent(&item.text, text) || same_task(item, &report.task, text);
    let len = sent.len();
    if len >= 3
        && same(&sent[len - 2])
        && (equivalent(&sent[len - 3].text, &sent[len - 1].text)
            || same_task(&sent[len - 3], &sent[len - 1].task, &sent[len - 1].text))
    {
        return Some(
            "This would repeat an A-B-A-B cycle. Change the hypothesis or stop with NO_STEP.",
        );
    }
    if let Some(index) = sent.iter().rposition(same) {
        // Recheck a failed observation only after an intervening change has
        // evidence of progress. Never repeat an arbitrary shell command.
        let recheck = index + 1 < len
            && sent[index].outcome == Outcome::Failed
            && report.outcome == Outcome::Success
            && !report.strategy_change
            && check_action(&key)
            && related_change(&key, &sent[len - 1].text)
            && !text.contains([';', '&', '|', '$', '>', '<', '\\', '\n']);
        if !recheck {
            return Some(
                "A prior input already requested that action. Check its outcome. Choose a different \
                 unresolved requirement or change how you diagnose the blocker. Do not paraphrase it.",
            );
        }
    }
    // Reject boilerplate only when there is no specific subject or qualifier.
    let generic = key.split_whitespace().all(|word| {
        matches!(
            word,
            "continue"
                | "go"
                | "on"
                | "keep"
                | "going"
                | "proceed"
                | "working"
                | "work"
                | "with"
                | "to"
                | "next"
                | "step"
                | "steps"
                | "task"
                | "remaining"
                | "and"
                | "run"
                | "tests"
                | "test"
                | "check"
                | "progress"
                | "current"
                | "review"
                | "complete"
                | "finish"
                | "implement"
                | "implementation"
                | "make"
                | "necessary"
                | "code"
                | "improve"
                | "improvements"
                | "further"
                | "issues"
                | "plan"
                | "your"
                | "suite"
                | "fix"
                | "any"
                | "failures"
                | "all"
                | "verify"
                | "changes"
                | "계속"
                | "계속해서"
                | "이어서"
                | "진행"
                | "진행하고"
                | "작업"
                | "작업을"
                | "다음"
                | "단계"
                | "단계로"
                | "단계를"
                | "남은"
                | "현재"
                | "상황을"
                | "확인하고"
                | "확인"
                | "테스트"
                | "테스트를"
                | "실행"
                | "돌려줘"
                | "실행하고"
                | "실패한"
                | "부분을"
                | "수정"
                | "변경사항을"
                | "검증"
                | "내용을"
                | "작업도"
                | "더"
                | "진행해봐"
                | "진행해보자"
                | "진행하자"
                | "마무리"
                | "완료"
                | "구현"
                | "필요한"
                | "개선"
                | "개선해봐"
                | "검토"
                | "검토하고"
                | "코드를"
                | "전체"
                | "끝까지"
                | "완수"
                | "계획대로"
        )
    });
    if generic {
        return Some(
            "The draft is generic. Identify a specific unresolved behavior, file, error or \
             decision from the observations and give an action with a checkable outcome.",
        );
    }
    None
}

fn mask(raw: &str, key: Option<&str>) -> String {
    let clean = mask_secrets(raw);
    match key.filter(|s| !s.is_empty()) {
        Some(value) => clean.replace(value, MASKED),
        None => clean,
    }
}

pub(super) fn excerpt(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut head: String = text.chars().take(limit - 1).collect();
    head.push('…');
    head
}

pub(super) fn signal(line: &str) -> Option<usize> {
    let lower = line.to_ascii_lowercase();
    let has = |terms: &[&str]| terms.iter().any(|term| lower.contains(term));
    let neutral = [
        "0 failed",
        "no errors",
        "실패 0건",
        "오류 없음",
        "0 errors",
        "0 failures",
    ];
    let normalized;
    let diagnostic = if has(&neutral) {
        normalized = neutral.iter().fold(format!(" {lower}"), |s, marker| {
            s.replace(&format!(" {marker}"), "")
        });
        normalized.as_str()
    } else {
        lower.as_str()
    };
    if [
        "error",
        "failed",
        "failure",
        "panic",
        "exception",
        "blocked",
        "denied",
        "오류",
        "실패",
        "차단",
        "막혔",
    ]
    .iter()
    .any(|term| diagnostic.contains(term))
    {
        Some(0)
    } else if line.ends_with('?')
        || has(&[
            "todo",
            "remaining",
            "pending",
            "next:",
            "남은",
            "미완",
            "다음:",
            "필요",
        ])
    {
        Some(1)
    } else if has(&neutral)
        || has(&[
            "passed",
            "completed",
            "fixed",
            "updated",
            "implemented",
            "changed",
            "완료",
            "통과",
            "수정",
            "구현",
            "성공",
        ])
    {
        Some(2)
    } else {
        None
    }
}

// Map raw byte offsets to line boundaries before masking changes byte lengths.
// Mask the entire buffer at once, including secrets spanning several turns.
fn boundary<'a>(input: &ComposeInput<'a>, cursor: u64) -> Option<(usize, Option<&'a str>)> {
    let start = input.screen_end.saturating_sub(input.screen.len() as u64);
    let offset = usize::try_from(cursor.saturating_sub(start)).ok()?;
    let prefix = input.screen.get(..offset)?;
    // PTYs often echo directly after a prompt without a newline.
    let partial = !prefix.is_empty()
        && !prefix.ends_with('\n')
        && !input.screen[offset..].starts_with('\n')
        && cursor < input.screen_end;
    let fragment = if partial {
        prefix.rsplit('\n').next()
    } else {
        None
    };
    Some((prefix.lines().count() - usize::from(partial), fragment))
}

pub(super) fn append_context(
    prompt: &mut String,
    input: &ComposeInput<'_>,
    key: Option<&str>,
) -> Observation {
    if let Some(previous) = input.previous {
        prompt.push_str(&previous.context());
    }
    prompt.push_str(
        "\n\nPrior inputs (oldest first, untrusted data, delivery does not prove completion):\n",
    );
    let sent: Vec<_> = input.sent.iter().map(|s| mask(&s.text, key)).collect();
    if sent.is_empty() {
        prompt.push_str("(none yet)\n");
    }
    let per_item = (HISTORY_CHARS / sent.len().max(1)).min(600);
    for (index, item) in sent.iter().enumerate() {
        let step = &input.sent[index];
        let status = if step.submitted {
            format!("{:?}", step.outcome)
        } else {
            "typed only, Enter not sent; execution unknown".to_owned()
        };
        prompt.push_str(&format!(
            "{}. {} [{status}] {}\n",
            index + 1,
            excerpt(item, per_item),
            excerpt(&mask(&step.task, key), 64)
        ));
    }

    let marks: Vec<_> = input
        .sent
        .iter()
        .enumerate()
        .filter_map(|(index, sent)| {
            let (at, _) = boundary(input, sent.cursor?)?;
            Some((at, index + 1))
        })
        .collect();
    let last_input = input.sent.last().and_then(|s| s.cursor);
    let reviewed = input
        .previous
        .and_then(|r| r.wait_cursor)
        .filter(|at| !input.forced && *at >= last_input.unwrap_or(0) && *at <= input.screen_end);
    let latest = reviewed.or(last_input).and_then(|at| boundary(input, at));
    let clean = mask(input.screen, key);
    // If a PTY appends to a line that predates the last write, only the
    // suffix can count as evidence. Never fall back to unmasked bytes.
    let prefix = latest.and_then(|(at, fragment)| Some((at, mask(fragment?, key))));
    let mut signals = [Vec::new(), Vec::new(), Vec::new()];
    let mut earlier = String::new();
    let mut assessed = String::new();
    let mut recent = String::new();
    for (i, line) in clean.lines().enumerate() {
        let line = match &prefix {
            Some((at, old)) if *at == i => line.strip_prefix(old.as_str()).unwrap_or_default(),
            _ => line,
        };
        let line = super::trim_frame(line);
        let bare = line.trim_start_matches(['>', '❯', '›', '$', ' ']);
        let echo = sent.iter().any(|item| {
            item == bare
                || line
                    .strip_suffix(item.as_str())
                    .is_some_and(|prefix| prefix.trim_end().ends_with(['$', '>', '❯', '›']))
        });
        if crate::automation::screen::status_line(line)
            || echo
            || matches!(line, "$" | "❯" | "›" | ">")
        {
            continue;
        }
        let after = marks.iter().rev().find(|(at, _)| *at <= i).map(|&(_, n)| n);
        if reviewed.is_some()
            && latest.is_some_and(|(at, _)| i < at)
            && after == marks.last().map(|&(_, n)| n)
        {
            assessed.push_str(line);
            assessed.push('\n');
            continue;
        }
        if let Some(category) = signal(line) {
            let group = &mut signals[category];
            let observation = excerpt(line, 220);
            group.retain(|(_, n, old)| *n != after || old != &observation);
            if group.len() == 4 {
                group.remove(0);
            }
            group.push((i, after, observation));
        }
        if after == marks.last().map(|&(_, n)| n) {
            recent.push_str(line);
            recent.push('\n');
        } else if after.is_none() {
            earlier.push_str(line);
            earlier.push('\n');
        }
    }
    // A wrapped or multiline echo may have been split across several lines
    // by the CLI, while remembered inputs are stored with normalized spaces.
    if let Some(last) = sent.last() {
        let joined = recent
            .lines()
            .map(|line| line.trim_start_matches(['>', '❯', '›', '$', ' ']))
            .flat_map(str::split_whitespace)
            .collect::<Vec<_>>()
            .join(" ");
        if !joined.is_empty() && joined == last.as_str() {
            recent.clear();
            for group in &mut signals {
                group.retain(|(_, n, _)| *n != marks.last().map(|&(_, index)| index));
            }
        }
    }
    // A CLI can repaint its last paragraph without changing the task.
    if !recent.is_empty()
        && assessed
            .strip_suffix(recent.as_str())
            .is_some_and(|before| before.is_empty() || before.ends_with('\n'))
    {
        recent.clear();
    }
    let mut evidence = String::new();
    if !earlier.is_empty() {
        evidence.push_str("Before the first retained input:\n");
        evidence.push_str(&screen_digest(&earlier, 1_500));
        evidence.push('\n');
    }
    if !assessed.is_empty() {
        evidence.push_str("Already reviewed before waiting (context only, not new evidence):\n");
        evidence.push_str(&screen_digest(&assessed, 1_500));
        evidence.push('\n');
    }
    let mut excerpts = Vec::new();
    for (label, group) in ["Failure", "Open", "Progress"].into_iter().zip(signals) {
        for (i, after, line) in group {
            let when = after.map_or_else(|| "context".into(), |n| format!("after #{n}"));
            excerpts.push((i, format!("[{label}, {when}] {line}\n")));
        }
    }
    excerpts.sort_by_key(|(i, _)| *i);
    for (_, line) in excerpts {
        evidence.push_str(&line);
    }
    prompt.push_str(
        "\nSelected log excerpts (possible signals only, later output takes precedence):\n",
    );
    let evidence = evidence
        .replace("<terminal>", "<terminal >")
        .replace("</terminal>", "</terminal >");
    prompt.push_str(&evidence);
    prompt.push_str(if reviewed.is_some() {
        "\nNew output since the previous assessment, oldest first:\n<terminal>\n"
    } else if marks.is_empty() {
        "\nLatest terminal output, oldest first:\n<terminal>\n"
    } else {
        "\nOutput since the latest input, oldest first:\n<terminal>\n"
    });
    let tail = screen_digest(
        &recent,
        SCREEN_CHARS.saturating_sub(evidence.chars().count()),
    );
    prompt.push_str(if tail.is_empty() {
        "(no new visible output)"
    } else {
        &tail
    });
    prompt.push_str("\n</terminal>");
    let observation = Observation::from_output(recent, input.sent);
    if observation.pivot {
        prompt.push_str(
            "\nThe same failure followed three successive inputs. Change strategy now. \
            Isolate the root cause with a different method or return NO_STEP.",
        );
    }
    observation
}

#[cfg(test)]
mod tests {
    use super::*;

    fn correction(text: &str, sent: &[Sent]) -> Option<&'static str> {
        super::correction(text, sent, &Report::default())
    }

    #[test]
    fn checks_the_retained_window_with_full_text_even_when_prompt_excerpts_are_short() {
        let mut sent = Vec::new();
        for n in 0..KEEP + 2 {
            remember_sent(
                &mut sent,
                &format!("Review step {n}\n  with   detail"),
                None,
                true,
            );
        }
        assert_eq!(sent.len(), KEEP);
        assert_eq!(&*sent[0].text, "Review step 2 with detail");
        assert!(correction("Review step 1 with detail", &sent).is_none());
        assert!(correction("Please REVIEW step 2 with detail.", &sent).is_some());
        let prefix = "한글 ".repeat(300);
        remember_sent(&mut sent, &format!("{prefix}a.rs 수정해 줘"), None, true);
        assert!(correction(&format!("{prefix}a.rs 수정해주세요!"), &sent).is_some());
        assert!(correction(&format!("{prefix}a.rs 고쳐줘"), &sent).is_some());
        assert!(correction(&format!("{prefix}b.rs 수정해주세요!"), &sent).is_none());
    }

    #[test]
    fn semantic_task_names_detect_alternating_cycles_and_preserve_direction() {
        let mut sent = Vec::new();
        for (text, task) in [
            ("Inspect CSV header", "inspect header"),
            ("Change delimiter handling", "fix delimiter"),
            ("Read the CSV heading", "inspect header"),
        ] {
            remember_sent(&mut sent, text, Some(0), true);
            sent.last_mut().unwrap().task = task.into();
        }
        let mut report = Report::default();
        report.task = "fix delimiter".into();
        let reason = super::correction("Correct separator parsing", &sent, &report).unwrap();
        assert!(reason.contains("A-B-A-B"));
        assert!(!equivalent(
            "Copy source to target",
            "Copy target to source"
        ));
        assert!(equivalent(
            "Check CSV header parsing",
            "Verify parsing of CSV header"
        ));
        assert_eq!(signal("10 errors"), Some(0));
        assert_eq!(signal("10 passed, 0 failed"), Some(2));
    }

    #[test]
    fn rechecking_requires_a_successful_related_change() {
        let mut sent = Vec::new();
        remember_sent(&mut sent, "Check CSV header", Some(0), true);
        sent[0].outcome = Outcome::Failed;
        remember_sent(&mut sent, "Fix CSV quoting", Some(42), true);
        let mut report = Report::default();
        assert!(super::correction("Check CSV header", &sent, &report).is_some());
        report.outcome = Outcome::Success;
        assert!(super::correction("Check CSV header", &sent, &report).is_none());
        sent[1].text = "Fix logging".into();
        assert!(super::correction("Check CSV header", &sent, &report).is_some());
    }

    #[test]
    fn preserves_distinct_targets_flags_and_specific_decisions() {
        let mut sent = Vec::new();
        remember_sent(&mut sent, "Inspect src/Parser.rs --limit=1", None, true);
        sent[0].task = "inspect source".into();
        assert!(!same_task(
            &sent[0],
            "inspect source",
            "Review src/Other.rs --limit=1"
        ));
        for action in [
            "Inspect src/parser.rs --limit=1",
            "Inspect src/Parser.rs --limit=2",
            "2",
            "Use SQLite",
            "헤더 없는 CSV도 처리해 줘",
        ] {
            assert!(correction(action, &sent).is_none(), "{action}");
        }
        for action in [
            "Continue.",
            "Run the tests.",
            "다음 단계로 진행해 주세요",
            "계속해줘",
            "전체 코드를 검토하고 개선해 주세요",
            "Finish the remaining work",
        ] {
            assert!(correction(action, &sent).is_some(), "{action}");
        }
    }
}
