import type { TerminalLink } from "../../generated/TerminalLink";
import type { TerminalLinkList } from "../../generated/TerminalLinkList";
import type { TerminalLinkRequest } from "../../generated/TerminalLinkRequest";
import { RpcClientError } from "./client";

/** 브라우저 미리보기용. 진짜 데몬처럼 차례를 보지는 않고 '지금 보내기'만 센다. */
export class MockTerminalLinks {
  private links: TerminalLink[] = [];

  request(req: TerminalLinkRequest, uuid: () => string): TerminalLinkList {
    const send = (link: TerminalLink) => {
      link.sent++;
      link.last_sent_at_ms = Date.now();
      link.last_text = link.spec.mode === "raw" ? "마지막 답변" : "작업 요약";
      if (link.sent >= link.spec.max_sends) Object.assign(link, { status: "ended", reason: "max-fires" });
    };
    if (req.action === "create") {
      const { source, target } = req.spec;
      if (this.links.some(l => l.status !== "ended" && l.spec.source === source && l.spec.target === target)) {
        throw new RpcClientError("INVALID_STATE", "these terminals are already linked", false, { reason_code: "link-exists" });
      }
      const link: TerminalLink = { link_id: uuid(), spec: req.spec, status: "waiting", sent: 0 };
      if (req.send_last) send(link);
      this.links.push(link);
    } else if (req.action === "delete") {
      this.links = this.links.filter(l => l.link_id !== req.link_id);
    } else if (req.action !== "list") {
      const link = this.links.find(l => l.link_id === req.link_id);
      if (!link) throw new RpcClientError("INVALID_STATE", "the terminal link no longer exists", false, { reason_code: "link-gone" });
      const live = link.status !== "paused" && link.status !== "ended";
      if (req.action === "send" && live) send(link);
      if (req.action === "pause" && live) link.status = "paused";
      if (req.action === "resume" && !live) {
        if (link.status === "ended") link.sent = 0;
        link.status = "waiting";
        delete link.reason;
      }
    }
    return structuredClone({ links: this.links });
  }
}
