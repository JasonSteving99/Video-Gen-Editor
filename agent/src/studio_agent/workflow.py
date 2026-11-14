"""The Storyboard Director: a Pydantic AI agent on the Temporal agent harness.

It plans and builds a video project with Coder's file and shell tools, working in a Modal sandbox
on the session's directory of the shared volume. One harness session is one project.

Messages:
  * ``btw``: ask what the director is up to. Joins a running turn without steering it, and answers
    with a second run of the same agent on the director's history so far, tools off (see btw.py).
  * ``chat``: talk to the director. Sent while it is working, the message steers the open turn
    instead: the harness appends it to the next tool result the model sees.
  * ``set_phase``: approve the storyboard or script (or go back), as the old app's buttons did.
  * ``set_model``: switch models between turns. A session can also pick one when it starts.
  * ``wake``: make sure the session's sandbox is running (it idles out), without a model turn.

The agent drives the UI through ``show_user``, a callback tool the studio web app answers.
"""

from __future__ import annotations

from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError
from temporalio.contrib.workflow_streams import WorkflowStream

with workflow.unsafe.imports_passed_through():
    # Imported up front, outside the workflow sandbox: resolving the model and the workspace in
    # workflow code would otherwise import these lazily, and a provider SDK alone can take long
    # enough to trip Temporal's deadlock detector on a cold worker.
    import pydantic_ai.models.anthropic  # noqa: F401
    import pydantic_ai.providers.anthropic  # noqa: F401
    import pydantic_ai.models.openai  # noqa: F401
    import pydantic_ai.providers.openai  # noqa: F401
    import pydantic_ai_harness.modal_sandbox  # noqa: F401
    from pydantic import BaseModel, Field
    from pydantic_ai import Agent, RunContext
    from pydantic_ai.messages import ModelMessage
    from pydantic_ai.workspaces import WorkspaceRef
    from pydantic_ai_harness.coder import Coder

    from temporal_agent_harness.ai_sdks.pydantic_ai_harness import (
        HarnessDeps,
        TemporalAgentHarnessDurability,
        build_harness_toolset,
        harness_model,
    )
    from temporal_agent_harness.harness import agent
    from temporal_agent_harness.harness.agent_protocol import (
        AgentConfig,
        MessageContext,
        MidTurn,
        TextMessage,
        TextReply,
        ToolApprovalPolicy,
    )
    from temporal_agent_harness.harness.agent_workflow import AgentWorkflowRunner, Injected
    from temporal_agent_harness.harness.state import HarnessState

    from .bridge import HarnessToolBridge
    from .btw import BTW_SETTINGS, LiveHistory, side_question_history
    from .config import AGENT_NAME, WORKFLOW_TYPE
    from .instructions import Phase, instructions
    from .models import DEFAULT_MODEL, ModelChoice, check_model
    from .repo import AttachRepoRequest, RepoInfo, RepoSource, attach_repo, parse_repo_url
    from .scripted import scripted_model
    from .ui_tools import UI_TOOLS
    from .sandbox import (
        SandboxInfo,
        SandboxRequest,
        StudioWorkspace,
        ensure_session_sandbox,
        stop_session_sandbox,
    )


class StudioDeps(HarnessDeps):
    """Per-turn deps. Serialized into every activity, so keep them small: ids, not clients."""

    sandbox_id: str
    session_dir: str
    phase: Phase = "storyboard"
    repo: RepoInfo | None = None
    side_question: bool = False
    """A `btw` run: answers from the history, can't use tools, isn't mirrored as the director's work."""


def _instructions(ctx: RunContext[StudioDeps]) -> str:
    return instructions(ctx.deps.phase, ctx.deps.repo)


# Tools the studio web app runs (callback tools); they go through the harness directly.
_UI_TOOLS = build_harness_toolset(UI_TOOLS, id="studio-ui")


# A session picks its model per run (see `set_model`); this is only the agent's fallback. Model-name
# strings switch freely under Temporal; the scripted stand-in is an instance, so it is registered by key.
_AGENT = Agent(
    DEFAULT_MODEL,
    name=AGENT_NAME,
    deps_type=StudioDeps,
    instructions=_instructions,
    toolsets=[_UI_TOOLS],
    capabilities=[
        StudioWorkspace(),
        # Delegation and repo instruction files aren't useful here; the file and shell tools are.
        Coder(repo_context=False, sub_agents=False),
        HarnessToolBridge(skip=frozenset(tool.__name__ for tool in UI_TOOLS)),
        LiveHistory(),
        TemporalAgentHarnessDurability(models={"scripted": harness_model(scripted_model())}),
    ],
)


class StudioState(HarnessState):
    """Observable session state; the UI receives every change as a JSON Patch."""

    title: str = "Untitled video"
    phase: Phase = "storyboard"
    model: ModelChoice = DEFAULT_MODEL
    preview_url: str | None = Field(default=None, description="Public URL serving the session's files.")
    sandbox_id: str | None = None
    session_dir: str | None = None
    repo: RepoInfo | None = Field(default=None, description="The public codebase attached at setup, if any.")


class StudioStart(BaseModel):
    """Optional settings for a new session."""

    title: str = Field(default="Untitled video", description="What the video is called.")
    model: ModelChoice = Field(default=DEFAULT_MODEL, description="The model the director runs on. Change it later with set_model.")
    repo: str | None = Field(
        default=None,
        description=(
            "A public repository or pull request to explain, e.g. https://github.com/owner/name/pull/123. "
            "Setup clones it into the session's repo/ folder. Public repositories only."
        ),
    )


class ModelChange(BaseModel):
    """Switch the model the director runs on, from the next turn on."""

    model: ModelChoice


class Wake(BaseModel):
    """Start the session's sandbox if it has idled out."""


class Awake(BaseModel):
    """The running sandbox's public URL."""

    preview_url: str


class PhaseChange(BaseModel):
    """Move the project to a phase: "script" approves the storyboard, "video" approves the script."""

    phase: Phase


_PHASE_START: dict[Phase, str] = {
    "storyboard": "The user moved the project back to the storyboard. Ask what they want to change.",
    "script": "The user approved the storyboard. Write the script.",
    "video": "The user approved the script. Build the video.",
}


@agent.defn(name=WORKFLOW_TYPE)
class StoryboardDirectorWorkflow:
    """Plans and builds a video with you: storyboard, then script, then a Remotion video."""

    studio = agent.state(StudioState)

    @agent.init
    def __init__(self, config: AgentConfig, data: StudioStart | None = None) -> None:
        self._runner = AgentWorkflowRunner(
            config,
            stream=WorkflowStream(),
            # The sandbox holds no credentials, so its tools need no gate.
            approval_policy_default=ToolApprovalPolicy.dangerously_skip_all(),
        )
        self._history: list[ModelMessage] = []
        # The running turn's messages so far (LiveHistory reports them), for `btw`.
        self._live: list[ModelMessage] | None = None
        self._start = data or StudioStart()
        # Whether a model run is in progress: only then does a mid-turn chat steer it. (A turn can
        # also be open for a quick `wake`, which a chat should not be swallowed by.)
        self._model_running = False
        # One sandbox start at a time: a `wake` and a chat arriving together after the sandbox
        # expired would otherwise each start one.
        self._ensuring = False

    @agent.setup
    async def setup(self) -> None:
        await self._require_model(self._start.model)
        source = self._repo_source()  # before the sandbox starts, so a bad URL fails right away
        with self.studio.mutate() as draft:
            draft.model = self._start.model
            draft.title = self._start.title.strip() or "Untitled video"
        info = await self._ensure_sandbox()
        if source:
            await self._attach_repo(source, info)

    def _repo_source(self) -> RepoSource | None:
        if not (self._start.repo or "").strip():
            return None
        try:
            return parse_repo_url(self._start.repo or "")
        except ValueError as err:
            raise ApplicationError(str(err), type="InvalidRepo", non_retryable=True) from None

    async def _attach_repo(self, source: RepoSource, info: SandboxInfo) -> None:
        try:
            repo = await workflow.execute_activity(
                attach_repo,
                AttachRepoRequest(sandbox_id=info.sandbox_id, session_dir=info.session_dir, source=source),
                # A big repository's partial clone can take a few minutes.
                start_to_close_timeout=timedelta(minutes=25),
                retry_policy=RetryPolicy(maximum_attempts=3),
            )
        except ActivityError as err:
            # The user asked for this codebase; don't start a session without it, or leave its sandbox up.
            await workflow.execute_activity(
                stop_session_sandbox, info.sandbox_id, start_to_close_timeout=timedelta(minutes=2)
            )
            cause = err.cause.message if err.cause else str(err)
            raise ApplicationError(cause, type="RepoAttachFailed", non_retryable=True) from None
        with self.studio.mutate() as draft:
            draft.repo = repo

    @agent.teardown
    async def teardown(self) -> None:
        if sandbox_id := self.studio.current.sandbox_id:
            await workflow.execute_activity(
                stop_session_sandbox, sandbox_id, start_to_close_timeout=timedelta(minutes=2)
            )

    @agent.accepts(mid_turn=MidTurn.ACCEPT)
    async def chat(self, message: TextMessage, ctx: Injected[MessageContext]) -> TextReply:
        """Talk to the director. Sent while it is working, your message steers what it is doing."""
        if ctx.joined_turn and self._model_running:
            self._runner.steer(message.text)
            return TextReply(text="")
        return TextReply(text=await self._turn(message.text))

    @agent.accepts(mid_turn=MidTurn.ACCEPT)
    async def btw(self, message: TextMessage) -> TextReply:
        """Ask what the director is up to. Answered on the side, from its work so far: it never steers it."""
        running = self._model_running and self._live is not None
        history = side_question_history(self._live if running and self._live is not None else self._history, message.text)
        # Same agent, model, instructions (deps), and declared tools as the director's own requests,
        # so the provider's prompt cache covers the history; BTW_SETTINGS turns the tools off.
        info = await self._ensure_sandbox()
        result = await _AGENT.run(
            None,
            deps=self._deps(info, side_question=True),
            message_history=history,
            model=self.studio.current.model,
            model_settings=BTW_SETTINGS,
            workspace=WorkspaceRef(provider="modal", id=info.sandbox_id),
        )
        return TextReply(text=str(result.output))

    def observe_messages(self, messages: list[ModelMessage]) -> None:
        """Called by LiveHistory, in workflow code, as the director's run progresses."""
        self._live = messages

    @agent.accepts(mid_turn=MidTurn.ENQUEUE)
    async def set_phase(self, message: PhaseChange) -> TextReply:
        """Approve the storyboard (phase "script"), approve the script (phase "video"), or go back."""
        with self.studio.mutate() as draft:
            draft.phase = message.phase
        return TextReply(text=await self._turn(_PHASE_START[message.phase]))

    @agent.accepts(mid_turn=MidTurn.ENQUEUE)
    async def set_model(self, message: ModelChange) -> TextReply:
        """Switch models. Sent while the director is working, it takes effect when the turn ends."""
        await self._require_model(message.model)
        previous = self.studio.current.model
        with self.studio.mutate() as draft:
            draft.model = message.model
        return TextReply(text=f"Switched from {previous} to {message.model}. The conversation continues as is.")

    @agent.accepts(mid_turn=MidTurn.ACCEPT)
    async def wake(self, message: Wake, ctx: Injected[MessageContext]) -> Awake:
        """Make sure the sandbox is running, e.g. when the user opens a project that has idled out."""
        if ctx.joined_turn:  # a turn is running, so its sandbox is too
            return Awake(preview_url=self.studio.current.preview_url or "")
        return Awake(preview_url=(await self._ensure_sandbox()).preview_url)

    async def _require_model(self, model: str) -> None:
        reason = await workflow.execute_activity(
            check_model, model, start_to_close_timeout=timedelta(seconds=30)
        )
        if reason:
            raise ApplicationError(reason, type="ModelUnavailable", non_retryable=True)

    async def _ensure_sandbox(self) -> SandboxInfo:
        """The session's running sandbox, replacing it if it has stopped (files stay on the volume)."""
        await workflow.wait_condition(lambda: not self._ensuring)
        self._ensuring = True
        try:
            return await self._ensure_sandbox_once()
        finally:
            self._ensuring = False

    async def _ensure_sandbox_once(self) -> SandboxInfo:
        info = await workflow.execute_activity(
            ensure_session_sandbox,
            SandboxRequest(session_id=workflow.info().workflow_id, sandbox_id=self.studio.current.sandbox_id),
            # The first sandbox may wait for Modal to build the studio image.
            start_to_close_timeout=timedelta(minutes=30),
            retry_policy=RetryPolicy(maximum_attempts=3),
        )
        if info.sandbox_id != self.studio.current.sandbox_id:
            with self.studio.mutate() as draft:
                draft.sandbox_id = info.sandbox_id
                draft.preview_url = info.preview_url
                draft.session_dir = info.session_dir
        return info

    async def _turn(self, prompt: str) -> str:
        self._model_running = True
        try:
            return await self._run_model(prompt)
        finally:
            self._model_running = False
            self._live = None

    def _deps(self, info: SandboxInfo, *, side_question: bool = False) -> StudioDeps:
        return StudioDeps(
            runner=self._runner,
            sandbox_id=info.sandbox_id,
            session_dir=info.session_dir,
            phase=self.studio.current.phase,
            repo=self.studio.current.repo,
            side_question=side_question,
        )

    async def _run_model(self, prompt: str) -> str:
        info = await self._ensure_sandbox()
        result = await _AGENT.run(
            prompt,
            deps=self._deps(info),
            message_history=self._history,
            model=self.studio.current.model,
            # Continue in the current sandbox even if the history names an expired one.
            workspace=WorkspaceRef(provider="modal", id=info.sandbox_id),
        )
        self._history = result.all_messages()
        return str(result.output)
