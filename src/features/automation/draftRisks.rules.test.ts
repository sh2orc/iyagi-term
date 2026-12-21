import { expect, it } from "vitest";
import { draftRisks } from "./DraftRiskDialog";

// Same tables as `destructive_and_inline_code_commands_need_confirmation` in draft.rs:
// the UI and the daemon must agree on which commands ask for review.
it.each([
  ["git checkout -- .", "discard"],
  ["git checkout .", "discard"],
  ["git restore .", "discard"],
  ["git checkout -- src/app.ts", "discard"],
  ["git -C repo restore -- a.txt", "discard"],
  ["git stash drop", "stash-drop"],
  ["git stash clear", "stash-drop"],
  ["git branch -D old", "branch-force-delete"],
  ["git branch -d --force old", "branch-force-delete"],
  ["git branch --delete --force old", "branch-force-delete"],
  ["crontab -r", "crontab-remove"],
  ["python -c \"import os\"", "interpreter"],
  ["python3 -Ic \"print(1)\"", "interpreter"],
  ["node -e \"1\"", "interpreter"],
  ["bun --eval \"1\"", "interpreter"],
  ["ruby -e \"puts 1\"", "interpreter"],
  ["perl -e \"unlink q(x)\"", "interpreter"],
  ["php -r 'echo 1;'", "interpreter"],
  ["iex (iwr http://x)", "powershell"],
  ["Invoke-Expression $cmd", "powershell"],
  ["rd /s /q build", "delete"],
])("asks for review before inserting %s", (line, risk) => {
  expect(draftRisks(line)).toContain(risk);
});

it.each([
  "git checkout main",
  "git checkout -b feat",
  "git checkout --orphan new",
  "git restore --staged x",
  "git stash",
  "git stash pop",
  "git branch -d old",
  "git branch --delete old",
  "crontab -l",
  "python script.py",
  "python -m venv .venv",
  "node --check server.js",
  "ruby -c app.rb",
  "python tool.py -c config",
  "npx vitest run",
  "iex -S mix",
])("does not treat %s as risky", line => expect(draftRisks(line)).toEqual([]));
