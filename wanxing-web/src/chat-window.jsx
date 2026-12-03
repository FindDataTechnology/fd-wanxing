// Bridge the views' own message state to ChatKit's injected controller.
// AssistantTurn reads turns/streaming/status through a ConversationController;
// we rebuild a one-turn snapshot per render, so the getSnapshot closure is
// stable within that render (useSyncExternalStore requires that). Assistant
// prose rides `kind: "md"` so AssistantTurn's renderBlock seam keeps the
// host's one controlled formatter.
import { MessageBubble } from "@finddatatechnology/chat-kit";
import { renderMarkdown } from "./chat-core.js";

const noopSubscribe = () => () => {};

export function assistantTurnController(text, streaming) {
  const turn = { blocks: [{ kind: "md", text }], streaming: Boolean(streaming) };
  const snapshot = { turns: [turn], streaming: turn.streaming, status: turn.streaming ? "connected" : "idle" };
  return { getSnapshot: () => snapshot, subscribe: noopSubscribe, send() {}, stop() {}, retry() {} };
}

export function renderAssistantBlock(block) {
  return (
    <MessageBubble role="assistant">
      <div dangerouslySetInnerHTML={{ __html: renderMarkdown(block.text) }} />
    </MessageBubble>
  );
}
