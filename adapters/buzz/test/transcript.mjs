// Lines as Claude Code writes them to a session's transcript, with made-up words: what src/turns.mjs reads, and no more.
let n = 0;
const line = (o, at) => `${JSON.stringify({ uuid: `u-${++n}`, timestamp: new Date(at ?? Date.now()).toISOString(), isSidechain: false, ...o })}\n`;
export const channelText = (id, text = "made-up words") => `<channel source="plugin:ghost-protocol:buzz-channel" channel_id="c-1" event_id="${id}" author="a-1">\n${text}\n</channel>`;
const origin = { kind: "channel", server: "plugin:ghost-protocol:buzz-channel" };
/** A message that starts a turn. */
export const starts = (id, prompt, at, text) => line({ type: "user", promptId: prompt, isMeta: true, origin, message: { role: "user", content: channelText(id, text) } }, at);
/** A message taken while a turn runs. */
export const joins = (id, at) => line({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", origin, prompt: channelText(id) } }, at);
export const typed = (text, prompt, at) => line({ type: "user", promptId: prompt, message: { role: "user", content: text } }, at);
export const says = (text, at) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }, at);
export const toolResult = (prompt, at) => line({ type: "user", promptId: prompt, message: { role: "user", content: [{ type: "tool_result", content: "made-up result" }] } }, at);
export const stopSummary = (at) => line({ type: "system", subtype: "stop_hook_summary" }, at);
export const hookFeedback = (prompt, at) => line({ type: "user", promptId: prompt, isMeta: true, message: { role: "user", content: "Stop hook feedback: made-up" } }, at);
export const over = (at, pending = {}) => line({ type: "system", subtype: "turn_duration", durationMs: 1, ...pending }, at);
const notice = (task) => `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n</task-notification>`;
const taskOrigin = { kind: "task-notification", producer: "made-up" };
/** An agent's report starts a turn; its notification is still in the queue. */
export const reportStarts = (task, prompt, at) =>
  resultQueued(task, at) + line({ type: "user", promptId: prompt, isMeta: true, origin: { kind: "peer", from: task, handback: true }, message: { role: "user", content: "Another session sent a message: made-up" } }, at);
/** A background task's result: it waits in the queue; it leaves the queue for a turn that runs, and joins it; it starts a turn. */
export const resultQueued = (task, at) => line({ type: "queue-operation", operation: "enqueue", content: notice(task) }, at);
export const resultJoins = (task, at) =>
  line({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: notice(task) }, at) + line({ type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", origin: taskOrigin, prompt: notice(task) } }, at);
export const resultStarts = (task, prompt, at) => line({ type: "queue-operation", operation: "dequeue" }, at) + line({ type: "user", promptId: prompt, origin: taskOrigin, message: { role: "user", content: notice(task) } }, at);
export const apiError = (at) => line({ type: "assistant", isApiErrorMessage: true, error: "server_error", message: { role: "assistant", content: [{ type: "text", text: "API Error: made-up" }] } }, at);
export const interrupted = (at, tool = false) => line({ type: "user", interruptedMessageId: "m", message: { role: "user", content: [{ type: "text", text: `[Request interrupted by user${tool ? " for tool use" : ""}]` }] } }, at);
