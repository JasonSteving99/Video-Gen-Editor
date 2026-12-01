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

Subagents (Agent Kit): ``start_director`` / ``director_work`` / ``stop_director`` run another instance of
this same workflow as a child agent: same model, instructions, and tools, working in this session's
sandbox and folder. A subagent's turn is its own workflow, history, and event stream, so several run in
parallel, and their work doesn't fill the director's context. Code Mode (Agent Kit): ``run_code`` runs a
Python script that calls the director's tools and the subagent tools as async functions, with
``asyncio.gather`` for parallel calls (kit_tools.py).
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
    import pydantic_ai.models.google  # noqa: F401
    import pydantic_ai.providers.google  # noqa: F401
    import pydantic_ai.models.openai  # noqa: F401
    import pydantic_ai.providers.openai  # noqa: F401
    import pydantic_ai_harness.modal_sandbox  # noqa: F401
    from pydantic import BaseModel, Field
    from pydantic_ai import Agent, RunContext
    from pydantic_ai.exceptions import ModelQuotaExceededError, ModelRequestRejectedError
    from pydantic_ai.messages import ModelMessage
    from pydantic_ai.workspaces import WorkspaceRef
    from pydantic_ai_harness.coder import Coder

    from temporal_agent_kit.ai_sdks.pydantic_ai import (
        KitDeps,
        TemporalAgentKitDurability,
        build_kit_toolset,
        kit_model,
    )
    from temporal_agent_kit.subagent_toolset import SubagentToolPolicy
    from temporal_agent_kit import agent
    from temporal_agent_kit.agent_protocol import (
        AgentConfig,
        MessageContext,
        MidTurn,
        TextMessage,
        TextReply,
        ToolApprovalPolicy,
    )
    from temporal_agent_kit.agent_workflow import AgentWorkflowRunner, Injected
    from temporal_agent_kit.state import AgentState

    from .bridge import HarnessToolBridge
    from .btw import BTW_SETTINGS, LiveHistory, side_question_history
    from .config import AGENT_NAME, TASK_QUEUE, WORKFLOW_TYPE
    from pydantic_ai_harness.warn_on_cache_busts import WarnOnCacheBusts

    from .history import image_retention
    from .model_images import ImageReads
    from .instructions import SUBAGENT_TASK, Phase, instructions, turn_context
    from .kit_tools import HOST_TOOLS, RUN_CODE, RunCodeContext
    from .studio_tools import studio_tools
    from .models import DEFAULT_MODEL, DEFAULT_REVIEW_MODEL, ModelChoice, ReviewModelChoice, check_model
    from .repo import AttachRepoRequest, RepoInfo, RepoSource, attach_repo, parse_repo_url
    from .scripted import scripted_model
    from .ui_tools import UI_TOOLS
    from .sandbox import (
        SandboxInfo,
        SandboxRequest,
        StudioWorkspace,
        ensure_session_sandbox,
        SummaryRequest,
        project_summary,
        stop_session_sandbox,
    )


class StudioDeps(KitDeps):
    """Per-turn deps. Serialized into every activity, so keep them small: ids, not clients."""

    sandbox_id: str
    session_dir: str
    phase: Phase = "storyboard"
    repo: RepoInfo | None = None
    review_model: str = DEFAULT_REVIEW_MODEL
    """The vision model review_frames' reviewers run on."""
    side_question: bool = False
    """A `btw` run: answers from the history, can't use tools, isn't mirrored as the director's work."""


def _instructions(ctx: RunContext[StudioDeps]) -> str:
    # Static for the session (no phase, no per-turn state), so the provider caches the whole prefix.
    return instructions(ctx.deps.repo)


class StudioState(AgentState):
    """Observable session state; the UI receives every change as a JSON Patch."""

    title: str = "Untitled video"
    phase: Phase = "storyboard"
    model: ModelChoice = DEFAULT_MODEL
    review_model: ReviewModelChoice = DEFAULT_REVIEW_MODEL
    preview_url: str | None = Field(default=None, description="Public URL serving the session's files.")
    sandbox_id: str | None = None
    session_dir: str | None = None
    repo: RepoInfo | None = Field(default=None, description="The public codebase attached at setup, if any.")


class ParentSession(BaseModel):
    """Set when this session is another session's subagent: it works in the parent's sandbox and folder."""

    session_id: str
    sandbox_id: str
    session_dir: str
    preview_url: str | None = None
    phase: Phase
    repo: RepoInfo | None = None


class StudioStart(BaseModel):
    """Optional settings for a new session."""

    title: str = Field(default="Untitled video", description="What the video is called.")
    model: ModelChoice = Field(default=DEFAULT_MODEL, description="The model the director runs on. Change it later with set_model.")
    review_model: ReviewModelChoice = Field(
        default=DEFAULT_REVIEW_MODEL,
        description="The vision model review_frames' reviewer subagents run on (cheaper than the director's by default).",
    )
    repo: str | None = Field(
        default=None,
        description=(
            "A public repository or pull request to explain, e.g. https://github.com/owner/name/pull/123. "
            "Setup clones it into the session's repo/ folder. Public repositories only."
        ),
    )
    parent: ParentSession | None = Field(
        default=None,
        description="Set by a director starting this session as its subagent (start_director). Leave it unset.",
    )


class SubTask(BaseModel):
    """A self-contained piece of the project's work for a subagent."""

    task: str = Field(
        description=(
            "Everything the subagent needs, since it hasn't seen your conversation: the goal, the files it "
            "owns (and may write), the facts it needs from the project, the conventions to follow, and what "
            "to report back."
        )
    )


class SubReport(BaseModel):
    """The subagent's report on its task."""

    report: str


class ModelChange(BaseModel):
    """Switch the model the director runs on, from the next turn on."""

    model: ModelChoice
    review_model: ReviewModelChoice | None = Field(default=None, description="Also switch the frame reviewers' model.")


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
        if parent := self._start.parent:
            # A subagent: the parent's sandbox, folder, phase, and codebase; nothing to start or clone.
            with self.studio.mutate() as draft:
                draft.model = self._start.model
                draft.review_model = self._start.review_model
                draft.title = self._start.title
                draft.phase = parent.phase
                draft.repo = parent.repo
                draft.sandbox_id = parent.sandbox_id
                draft.session_dir = parent.session_dir
                draft.preview_url = parent.preview_url
            return
        await self._require_model(self._start.model)
        await self._require_model(self._start.review_model)
        source = self._repo_source()  # before the sandbox starts, so a bad URL fails right away
        with self.studio.mutate() as draft:
            draft.model = self._start.model
            draft.review_model = self._start.review_model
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
        if self._start.parent:  # the sandbox is the parent's, and it keeps working
            return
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
    async def work(self, message: SubTask) -> SubReport:
        """Do a self-contained piece of the project's work in this session's folder and report back.

        For a director's subagents (start_director, then director_work): the director gives each one a task
        and its own files, and they run in parallel."""
        return SubReport(report=await self._turn(SUBAGENT_TASK + message.task))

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
        if message.review_model:
            await self._require_model(message.review_model)
        previous = self.studio.current.model
        with self.studio.mutate() as draft:
            draft.model = message.model
            if message.review_model:
                draft.review_model = message.review_model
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
            SandboxRequest(session_id=self._session_id(), sandbox_id=self.studio.current.sandbox_id),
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

    def _session_id(self) -> str:
        """The session whose folder this works in: the parent's, for a subagent."""
        return self._start.parent.session_id if self._start.parent else workflow.info().workflow_id

    def subagent_start(self) -> StudioStart:
        """Start data for a subagent of this session (start_director calls it, in this workflow)."""
        if self._start.parent:
            raise ApplicationError("A subagent can't start subagents of its own; do the work yourself.", non_retryable=True)
        current = self.studio.current
        if not (current.sandbox_id and current.session_dir):
            raise ApplicationError("The session's sandbox isn't running yet.", non_retryable=True)
        return StudioStart(
            title=f"{current.title} (subagent)",
            model=current.model,
            review_model=current.review_model,
            parent=ParentSession(
                session_id=self._session_id(),
                sandbox_id=current.sandbox_id,
                session_dir=current.session_dir,
                preview_url=current.preview_url,
                phase=current.phase,
                repo=current.repo,
            ),
        )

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
            review_model=self.studio.current.review_model,
            side_question=side_question,
        )

    async def _run_model(self, prompt: str) -> str:
        info = await self._ensure_sandbox()
        # The phase and the project's state ride on the message (not the instructions, which stay cached).
        summary = await workflow.execute_activity(
            project_summary,
            SummaryRequest(sandbox_id=info.sandbox_id, session_dir=info.session_dir),
            start_to_close_timeout=timedelta(minutes=2),
            retry_policy=RetryPolicy(maximum_attempts=2),
        )
        result = await _AGENT.run(
            turn_context(self.studio.current.phase, summary) + prompt,
            deps=self._deps(info),
            message_history=self._history,
            model=self.studio.current.model,
            # Continue in the current sandbox even if the history names an expired one.
            workspace=WorkspaceRef(provider="modal", id=info.sandbox_id),
        )
        self._history = result.all_messages()
        return str(result.output)


# Subagents (Agent Kit): this same workflow as a child agent, sharing this session's sandbox and folder
# (StudioStart.parent). Only `work` is exposed; chat, btw, set_phase, and the rest stay the user's.
SUBAGENT_TOOLS = agent.subagent_toolset(
    StoryboardDirectorWorkflow,
    key="director",
    task_queue=TASK_QUEUE,
    workflow_type=WORKFLOW_TYPE,
    tools=SubagentToolPolicy.allow_only("work"),
    init_data=lambda: workflow.instance().subagent_start(),
)

# Code Mode (Agent Kit): one tool that runs a script calling the director's tools (kit_tools.py) and the
# subagent tools, e.g. several subagents at once with asyncio.gather.
RUN_CODE_TOOL = agent.code_mode_tool([*HOST_TOOLS, *SUBAGENT_TOOLS], name=RUN_CODE)

# Agent Kit tools, which go through the harness directly: the callback tools the studio web app runs
# (show_user), the subagent tools, and run_code.
_KIT_TOOLS = [*UI_TOOLS, *SUBAGENT_TOOLS, RUN_CODE_TOOL]
_UI_TOOLS = build_kit_toolset(_KIT_TOOLS, id="studio-ui")


# A session picks its model per run (see `set_model`); this is only the agent's fallback. Model-name
# strings switch freely under Temporal; the scripted stand-in is an instance, so it is registered by key.
_AGENT = Agent(
    DEFAULT_MODEL,
    name=AGENT_NAME,
    deps_type=StudioDeps,
    instructions=_instructions,
    toolsets=[_UI_TOOLS, studio_tools],
    capabilities=[
        StudioWorkspace(),
        # Delegation and repo instruction files aren't useful here; the file and shell tools are.
        Coder(repo_context=False, sub_agents=False),
        HarnessToolBridge(skip=frozenset(tool.__name__ for tool in _KIT_TOOLS)),
        # run_code's host functions reach the director's tools through this run's tool manager.
        RunCodeContext(),
        # read_file on an image: downscaled through image_for_model, with max_edge and region (inside the
        # bridge, so the harness still sees the call).
        ImageReads(),
        LiveHistory(),
        # Images are replaced with a stub once superseded or when their turn ends (see history.py).
        image_retention(),
        # Logs a warning when a request stops reading the cached prefix back.
        WarnOnCacheBusts(),
        TemporalAgentKitDurability(
            models={"scripted": kit_model(scripted_model())},
            # Long generations are normal (80 s, 6k tokens): give calls 5 minutes and rely on the model
            # activity's heartbeats to catch a stalled one. Retry transport errors, timeouts, 429s and 5xx
            # with backoff; requests the provider rejected (4xx: invalid request, context length, auth)
            # and exhausted quotas can't succeed on another attempt.
            model_activity_config=workflow.ActivityConfig(
                start_to_close_timeout=timedelta(minutes=5),
                heartbeat_timeout=timedelta(seconds=30),
                retry_policy=RetryPolicy(
                    initial_interval=timedelta(seconds=2),
                    backoff_coefficient=2.0,
                    maximum_interval=timedelta(seconds=60),
                    maximum_attempts=5,
                ),
            ),
            non_retryable_model_errors=(ModelRequestRejectedError, ModelQuotaExceededError),
            # Studio tools bundle and render in the sandbox (layout checks, reviews): minutes, not the
            # default 60 seconds. Not retried: a failure comes back to the model as the tool's result.
            toolset_activity_config={
                "studio-tools": workflow.ActivityConfig(
                    start_to_close_timeout=timedelta(minutes=12), retry_policy=RetryPolicy(maximum_attempts=1)
                )
            },
        ),
    ],
)
