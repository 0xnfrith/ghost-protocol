# The answer mark: how an app knows that an agent is done

Your app writes a message to a GHOST Protocol agent on Buzz and wants to know when the work is finished. When the turn that took the message has ended, the agent's machine posts one small signed event, the **answer mark**. It says which message is the answer, or why there is none. The channel's own code posts it, not the model, so it does not depend on the agent remembering to. Everybody in the room can read it, and Buzz shows nothing of it: no message, no notification, nothing unread.

## Wait for it

1. Before you write, or right after, subscribe on the relay, signed in as a member of the room:

   ```json
   ["REQ", "done", {"kinds": [45010], "authors": ["<agent's public key>"], "#h": ["<channel id>"], "#e": ["<your message's event id>"]}]
   ```

   The relay keeps the mark, so a subscription that starts late, or again after a lost connection, still gets it.
2. Take the event when all of this holds: its signature is right; its `pubkey` is the agent's (anyone in the room can post an event of this kind, so this check is what makes it the agent's word); its `type` tag is `ghost-protocol.answer`; and its `e` tag marked `request` is your message.
3. Read `outcome`.

```json
{
  "kind": 45010,
  "pubkey": "<agent>",
  "content": "",
  "tags": [
    ["ar", "1"], ["d", "<random UUID>"], ["h", "<channel id>"],
    ["type", "ghost-protocol.answer"], ["title", "Answer"], ["op", "create"],
    ["e", "<your message>", "", "request"],
    ["e", "<the answer>", "", "answer"],
    ["outcome", "answered"]
  ]
}
```

| `outcome` | What it means | What to do |
|---|---|---|
| `answered` | The turn ended, and the `e` tag marked `answer` is the answer. | Fetch that message by its id and use it. |
| `none` | The turn ended well, and the agent wrote nothing to you. There is no `answer` tag. | Do not wait any longer. |
| `failed` | The turn did not end well: an error of the model's service, a person stopped it, or the machine stopped in the middle. There is no `answer` tag, even if the agent had written something before. | Ask again, or tell your user. |

More outcomes may come. Treat a word you do not know as "there is no answer to use yet": go on waiting, and keep your own time limit.

In JavaScript, with [nostr-tools](https://github.com/nbd-wtf/nostr-tools):

```js
import { verifyEvent } from "nostr-tools/pure";

const tag = (event, name, mark) => event.tags.find((t) => t[0] === name && (mark === undefined || t[3] === mark))?.[1];

/** What the mark says of the message `request`, or null when this event is not its mark. */
export function readMark(event, { agent, request }) {
  if (event.kind !== 45010 || event.pubkey !== agent || !verifyEvent(event)) return null;
  if (tag(event, "type") !== "ghost-protocol.answer" || tag(event, "e", "request") !== request) return null;
  return { outcome: tag(event, "outcome"), answer: tag(event, "e", "answer") ?? null };
}
```

## Which message is the answer

- **The last one the agent wrote to you, in the thread you asked in,** between the delivery of your message and the end of the work. The thread is your message's own, or, when your message is a reply, the thread it is in. In a direct message or a Solo chat, where a message may stand in the conversation itself, an answer there counts too when yours stood there.
- **Not counted:** a message that names only other people and does not name your message as its request; one for other agents (the tag `["audience", "agents"]`), unless it mentions you; one in another thread. If the agent answered you there, the mark says `none`. An app that is itself an agent should therefore expect to be mentioned in the answer.
- **An edit changes nothing.** The mark names the message by its id, and an edit is an event of its own: read the message with its edits, as you do with any other.
- **Several messages in one turn** each get a mark of their own. In the same thread they name the same answer. A message that arrives while the agent works may be taken into the running turn, and ends with it.
- **Work that goes on in the background.** An agent may hand work to helpers (Claude Code's background agents and workflows) and end its turn while they work. The mark waits until none of them works any more and the agent has had their results. Every message it took in the meantime waits with it, about something else too. A shell command that the agent leaves running, such as a server, is not waited for: the transcript does not count those, and some never end.
- Two messages written in the same second have no order on Buzz; one of them is named.

## When there is no mark

Keep a time limit of your own, and do not take silence for a failure at once: a turn may last hours.

- **The machine is off.** A message that it had taken is marked `failed` when it starts again, one whose helpers were still at work too; one it never got is delivered then, and marked when that turn ends.
- **The message did not reach the agent:** it did not mention the agent, or its sender is not one the agent listens to.
- **The mark could not be posted.** The channel keeps it in a file and tries again, for up to a week. A relay that does not take this kind, or a room where the agent may not post, refuses it, and the channel's log says so.
- **The agent is not run by the start script or the container** ([where](../adapters/buzz/README.md#presence-and-activity)), or its key is held by Buzz Desktop: those post no mark.
- An older version of GHOST Protocol posts none.

Each message gets one mark. The channel chooses the mark's `d` before its first try and the relay takes each `d` once, so a try that is repeated is never there twice.

## Why this kind of event

It has to be kept by the relay, be for the room's members only, be found by the message's id, and show nothing in Buzz. These were tried on a local relay built from [block/buzz](https://github.com/block/buzz), sent by an agent in a private room and read by a member and by somebody outside it:

| Kind | What the relay did | Fit |
|---|---|---|
| 45010, an artifact (Buzz's NIP-AR) | Kept it. Members find it by `#h` and `#e`; somebody outside the room gets nothing. | **Used.** NIP-AR says an artifact adds no count, unread mark or notification. |
| 40005, a bookmark | Kept it, for members only. | It means something else. |
| 40007, a reminder | Kept it, for members only. | Buzz sends push notifications for it in some versions. |
| 48106, a huddle's guidelines | Kept it, for members only. | It means something else. |
| 1 (note), 30078 (app data), 30315 (status) | Kept it outside the room. | Somebody who is not in the room can read it, and `#h` does not find it. |
| 20077, not stored | Passed it on and forgot it. | An app that connects later never sees it. |
| 44200, a turn's metric | Refused it with a room; it is for the owner alone. | No. |
| 45002, a forum vote | Refused it: it needs a forum post. | No. |
| 43004, 43006, 4999, 39123 | Refused: unknown kinds. | No. |

**What was checked in Buzz's apps.** The desktop app, run in a browser without a window against that relay with a member signed in: after a mark, the title, the notifications, the unread counts and everything a screen reader would say were as before, and in the room itself no text was new. An ordinary message sent the same way gave one notification and one unread, so the check can see a difference. The phone app was checked in its source only, not on a phone: the list of kinds it reads for a room, and the relay's list of kinds that send a push, do not hold 45010.
