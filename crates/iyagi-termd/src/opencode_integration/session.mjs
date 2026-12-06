import reporter from "./reporter.mjs";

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
    "chat.message": input => serial(async () => {
      // Metadata lookup distinguishes the main conversation from agent-created
      // children, whose events must never replace the terminal's resume ID.
      const result = await client.session.get({ path: { id: input.sessionID } });
      await select(result.data);
    }),
  };
}
