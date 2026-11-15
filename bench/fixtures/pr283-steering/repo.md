# Attached codebase

- Source: https://github.com/temporal-community/temporal-agent-harness/pull/283
- Cloned to `repo/`, checked out at pull request #283's head (local branch `pr-283`), commit `97485b1119a5`.
- Partial clone: file contents download on demand, so prefer targeted commands over walking all history.

## Seeing the change

- Files changed: `git -C repo diff --stat origin/main...pr-283`
- The full diff: `git -C repo diff origin/main...pr-283` (add `-- <path>` for one file)
- Its commits: `git -C repo log --oneline origin/main..pr-283`

## Pull request #283: Steer an Agent Mid-Turn: the next tool result carries the user's message

- Author: JasonSteving99; merged
- Merges temporal-community:mid-turn-steering into main
- 2 commits, 76 files, +3000 −151
- https://github.com/temporal-community/temporal-agent-harness/pull/283

### Description

A user watching an agent work can now steer it mid-turn. A message handler that joins the open turn calls `runner.steer(text)`; the text is appended to the end of the next tool result that goes to the model, as a fixed XML block. Code Mode is safe by construction: only a tool call made outside any other tool call can carry steering, so a script's host calls, whose results the script reads programmatically, never see it. Steering still queued when the turn ends is dropped and reported, never carried into the next turn. Design: `docs/design/mid-turn-steering.md`.

## Agent side

One handler serves both cases: idle, it opens a turn; busy, it steers the open one.

```python
@agent.accepts(mid_turn=MidTurn.ACCEPT)
async def ask(self, message: TextMessage, ctx: Injected[MessageContext]) -> TextReply:
    """Chat with the assistant. Sent while it is working, the message steers it instead."""
    if ctx.joined_turn:
        self._runner.steer(message.text)  # returns at once; may rewrite or add to the text first
        return TextReply(text="")
    return TextReply(text=await self._handle_chat_turn(message.text))
```

The OpenAI Agents (including MCP) and Pydantic AI adapters attach steering automatically. A loop that builds model input itself claims it where it builds a tool result:

```python
result = await self._runner.run_tool(call.id, tool, **call.arguments)
if steering := self._runner.claim_steering(tool_id=call.id):  # None inside a tool call
    result = steering.append_to(result)
```

The model sees:

```xml
<steering_messages>
The user sent the following while you were working. Take them into account before continuing.
<message>Only cities by the sea.</message>
</steering_messages>
```

TypeScript is the same API: `runner.steer(text)` and `runner.claimSteering({ toolId })`.

## Events

- `steering_enqueued` `{ steering_id, text }`, with the steering message's `message_id` on the envelope.
- `steering_claimed` `{ steering_ids, tool_id }`, from the participant running the model loop. `tool_end.tool_output` stays the tool's own output.
- `steering_dropped` `{ steering_ids }`, just before `turn_end`.

Each steer has its own `steering_id`, and a claim or drop lists exactly the ones it settles, so no consumer relates them by stream order or timestamps.

## Product UI

`session.steering` holds the root agent's steering in its latest turn: `queued` now, and what that turn `claimed` or `dropped`. All three empty when the next turn opens. Each entry carries what the user sent (`messageId`, `handler`, typed `input`) apart from what the agent queued (`steeredText`), so a UI renders the user's words even when the agent augmented them. Lists keep their identity until a steer changes, so streamed reply text does not re-render them.

```tsx
function SteeringStatus({ sessionId }: { sessionId: string }) {
  const { queued, dropped } = useSteering<MontyChatAgent>({ sessionId });
  const session = useAgentSession<MontyChatAgent>({ sessionId });
  return (
    <>
      {queued.map((s) => <Chip key={s.steeringId}>{s.input.text} · waiting for the next tool result</Chip>)}
      {dropped.map((s) => (
        <Notice key={s.steeringId}>
          “{s.input.text}” never reached the model.
          <button onClick={() => session.sendMessage(s.handler, s.input)}>Send again</button>
        </Notice>
      ))}
    </>
  );
}
```

```svelte
{#each session.steering.queued as s (s.steeringId)}
  <Chip>{s.input.text} · waiting for the next tool result</Chip>
{/each}
```

## Also in this change

- **Examples:** `ask` steers mid-turn in the Monty chat agents (inline and subagent, Python and TypeScript) and in `code_mode_memory`, where it used to queue.
- **Console:** a steering message shows queued, sent to the model with its tool, or dropped with a resend button. The Logs pane files a claim under the tool call that carried it. Its event box now shows every event's raw wire frame, rather than a reconstruction that mixed in console-only fields.
- **Conformance:** a `steering` scenario with a claimed and a dropped steer, which the Python and TypeScript workers both pass.

## Testing

- Python: runner, adapters, Code Mode host calls, parallel tool calls and drop at turn end (`test_steering`); a Pydantic AI end-to-end turn (`test_pydantic_ai_steering`).
- TypeScript: runner and Code Mode (`steering_test`); an OpenAI Agents end-to-end turn asserting the block reaches the model's next request; client projection, `useSteering` and Svelte reactivity; console state and Logs pane.
- `bazel test //python/... //typescript/... //contract/... //conformance/...` passes, and so does `//:buildifier.check`.


https://github.com/user-attachments/assets/cdde367a-245b-4fbf-ab0a-dd13d06f0eb4

