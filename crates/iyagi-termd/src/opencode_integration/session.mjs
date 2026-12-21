import reporter from "./reporter.mjs";

// What a finished tool call tells the swarm: the file it read or changed, by path only. A patch
// is reduced to its file header lines, so no file content leaves OpenCode.
export function touched(tool, args) {
  const path = value => (typeof value === "string" && value && value.length <= 4096 ? value : undefined);
  if (typeof args?.patchText === "string") {
    const heads = args.patchText.match(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): .+$/gm) ?? [];
    return { name: "apply_patch", input: { command: ["*** Begin Patch", ...heads.slice(0, 32)].join("\n") } };
  }
  const file = path(args?.filePath);
  return { name: String(tool).slice(0, 64), input: file ? { file_path: file } : {} };
}

// Legacy server-plugin API, also supported by OpenCode 1.18.x.
export default async function IyagiSession({ client, directory }) {
  const report = reporter();
  let current;
  let currentDir = directory;
  let pending = Promise.resolve();
  const serial = task => {
    pending = pending.then(task).catch(() => {});
    return pending;
  };
  const select = async info => {
    if (!info || info.parentID || !info.id) return;
    const changed = current !== info.id;
    current = info.id;
    currentDir = info.directory || directory;
    await report(changed ? "SessionStart" : "UserPromptSubmit", current, currentDir);
  };
  return {
    event: ({ event }) => serial(async () => {
      if (event.type === "session.created") await select(event.properties?.info);
      else if (event.type === "session.error" && current && event.properties?.sessionID === current) {
        const data = event.properties.error?.data;
        if (data?.statusCode === 429 && typeof data.responseBody === "string" && data.responseBody.length <= 65536) {
          let codes;
          try {
            const error = JSON.parse(data.responseBody).error;
            codes = [error?.code, error?.type];
          } catch { return; }
          if (codes.some(value => value === "usage_limit_reached" || value === "subscription_quota_exceeded")) {
            await report("SubscriptionLimit", current, currentDir);
          }
        }
      }
      // The terminal's conversation finished its turn: the "response finished"
      // signal auto input waits for. Child and background sessions do not count.
      else if (event.type === "session.idle" && current && event.properties?.sessionID === current) {
        await report("Stop", current, currentDir);
      }
    }),
    // Swarm: tell the daemon which file this call touched, and hand the notes it returns (a peer
    // agent edited a file this terminal worked on, a peer's message) to the model with the result.
    "tool.execute.after": async (input, output) => {
      const id = current ?? input?.sessionID;
      const printed = await report("PostToolUse", id, currentDir, touched(input?.tool, input?.args));
      let note;
      try { note = JSON.parse(printed).hookSpecificOutput?.additionalContext; } catch { return; }
      if (typeof note === "string" && note && typeof output?.output === "string") output.output += `\n\n${note}`;
    },
    "chat.message": input => serial(async () => {
      // Metadata lookup distinguishes the main conversation from agent-created
      // children, whose events must never replace the terminal's resume ID.
      const result = await client.session.get({ path: { id: input.sessionID } });
      await select(result.data);
    }),
  };
}
