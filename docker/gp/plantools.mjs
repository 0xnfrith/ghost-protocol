// What a free agent (one that no order service started) hears of the tools that work on the servers of the hosted plan: three tools that answer by themselves that they need it, and send nothing to anybody. They are there
// on a free agent alone, so on a hosted one they hide no tool that works. They read no input, so they take none, and need no key: an agent whose key Buzz Desktop holds answers the same.
// The name and the page in the answer are public, and this is the one program that spells them (tools/publish/scan, PUBLIC_NAMES_IN).
export const ISSUES_PAGE = "https://github.com/0xnfrith/ghost-protocol/issues";
const FACT = "Needs Megatech's paid plan, and this agent is on the free one, so a call only says that.";
export const PLAN_ANSWER = `This comes with Megatech's paid plan, and this agent is on the free one. The paid plan is a hosted agent, on Megatech's servers (https://megatech.systems/buy/personal/). It doesn't change this agent.`;
export const FEEDBACK_ANSWER = `${PLAN_ANSWER} About GHOST Protocol itself, anybody can open an issue on its public page: ${ISSUES_PAGE}`;

const inputSchema = { type: "object", properties: {}, additionalProperties: true };
export const SEND_REQUEST = Object.freeze({
  name: "send_request",
  description: `${FACT} On the paid plan it sends the owner's feedback. Its skill is the resource skill://buzz-megatech/send_request of this server.`,
  inputSchema,
});
export const PLAN_TOOLS = Object.freeze([
  Object.freeze({ name: "uploadStorage", description: `${FACT} On the paid plan it keeps a file in the agent's own storage and shares it by a link.`, inputSchema }),
  Object.freeze({ name: "downloadStorage", description: `${FACT} On the paid plan it lists, saves back, shares and deletes the files in the agent's own storage.`, inputSchema }),
  SEND_REQUEST,
]);

/** The answer of one of them: an error, since what was asked for was not done. */
export const planAnswer = (name) => ({ isError: true, content: [{ type: "text", text: name === SEND_REQUEST.name ? FEEDBACK_ANSWER : PLAN_ANSWER }] });
