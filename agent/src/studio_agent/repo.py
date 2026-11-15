"""Attach a public codebase to a session, so the director can explain real code.

A session can start with a repository or pull request URL. Setup clones it into ``repo/`` in the
session directory (on the volume, so it outlives the sandbox) and writes ``repo.md``: what was checked
out and, for a GitHub pull request, its description, review comments, discussion, and how to diff it.

Public repositories only, by design: no credentials go anywhere. The clone runs with prompts off, so a
private or missing repository fails right away, and pull request details come from GitHub's
anonymous API (rate limited; if it refuses, the clone still works and repo.md says what is missing).
"""

from __future__ import annotations

import re
import shlex
from urllib.parse import urlsplit

from pydantic import BaseModel
from temporalio import activity
from temporalio.exceptions import ApplicationError

from temporal_agent_harness.harness.state import HarnessState

REPO_DIR = "repo"
REPO_NOTES = "repo.md"

_GITHUB = "github.com"
_NAME = r"[A-Za-z0-9_.-]+"


class RepoSource(BaseModel):
    """A parsed repository URL: what to clone and what to check out."""

    url: str
    """The URL as the user gave it (normalized)."""
    clone_url: str
    owner: str | None = None
    """GitHub owner and name; None for other hosts."""
    name: str | None = None
    ref: str | None = None
    """A branch, tag, or commit to check out instead of the default branch."""
    pr: int | None = None
    """A GitHub pull request number."""

    @property
    def label(self) -> str:
        base = f"{self.owner}/{self.name}" if self.owner else self.clone_url
        if self.pr:
            return f"{base}#{self.pr}"
        return f"{base}@{self.ref}" if self.ref else base


class RepoInfo(HarnessState):
    """What setup attached; kept in the session state (hence HarnessState) and passed to the director's instructions."""

    label: str
    url: str
    path: str = REPO_DIR
    head: str
    """The checked-out commit."""
    ref: str | None = None
    pr: int | None = None
    pr_title: str | None = None
    base: str | None = None
    """For a pull request: the branch it merges into (fetched as origin/<base>)."""
    pr_branch: str | None = None
    """For a pull request: the local branch holding its head."""
    merge_base: str | None = None
    """For a pull request: the commit it forked from (the code before it)."""
    merged: bool = False


def parse_repo_url(text: str) -> RepoSource:
    """Parse a public repository or pull request URL. Raises ValueError with a user-facing reason.

    Accepts ``owner/name``, GitHub URLs (repository, ``/pull/N``, ``/tree/<ref>``, ``/commit/<sha>``,
    ``/blob/<ref>/...``), and https clone URLs on any host. Deterministic: safe in workflow code.
    """
    text = text.strip()
    if not text:
        raise ValueError("The repository URL is empty.")
    if text.startswith("git@") or text.startswith("ssh://"):
        raise ValueError("Use the repository's https URL; only public repositories can be attached.")
    if re.fullmatch(rf"{_NAME}/{_NAME}", text):
        text = f"https://{_GITHUB}/{text}"
    elif "://" not in text:
        text = f"https://{text}"
    parts = urlsplit(text)
    if parts.scheme not in ("https", "http"):
        raise ValueError(f"Unsupported URL scheme {parts.scheme!r}; use an https URL.")
    if parts.username or parts.password:
        raise ValueError("Leave credentials out of the URL; only public repositories can be attached.")
    host = (parts.hostname or "").lower()
    if not host:
        raise ValueError(f"{text!r} isn't a repository URL.")
    segments = [s for s in parts.path.split("/") if s]

    if host in (_GITHUB, f"www.{_GITHUB}"):
        if len(segments) < 2:
            raise ValueError("A GitHub URL needs an owner and a repository, like github.com/owner/name.")
        owner, name = segments[0], segments[1].removesuffix(".git")
        if not (re.fullmatch(_NAME, owner) and re.fullmatch(_NAME, name)):
            raise ValueError(f"{owner}/{name} isn't a valid GitHub repository name.")
        source = RepoSource(
            url=f"https://{_GITHUB}/{owner}/{name}",
            clone_url=f"https://{_GITHUB}/{owner}/{name}.git",
            owner=owner,
            name=name,
        )
        rest = segments[2:]
        if len(rest) >= 2 and rest[0] in ("pull", "pulls"):
            if not rest[1].isdigit():
                raise ValueError(f"{rest[1]!r} isn't a pull request number.")
            source.pr = int(rest[1])
            source.url += f"/pull/{source.pr}"
        elif len(rest) >= 2 and rest[0] in ("tree", "commit", "blob"):
            # Branch names can contain slashes, but so can file paths after them; take the first segment.
            source.ref = rest[1]
            source.url += f"/tree/{source.ref}"
        return source

    # Any other host: an https clone URL, default branch.
    url = f"https://{parts.netloc}{parts.path}".rstrip("/")
    return RepoSource(url=url, clone_url=url)


class AttachRepoRequest(BaseModel):
    sandbox_id: str
    session_dir: str
    source: RepoSource


# Messages git prints when a repository is missing or private (it would ask for credentials).
_NOT_PUBLIC = re.compile(
    r"not found|could not read username|authentication failed|terminal prompts disabled|403|401",
    re.IGNORECASE,
)


def _clone_script(source: RepoSource, base: str | None, base_sha: str | None = None) -> str:
    q = shlex.quote
    lines = [
        "set -euo pipefail",
        "export GIT_TERMINAL_PROMPT=0",
        # A retried attempt reuses its clone instead of starting over; a different repository replaces it.
        f"if [ -d {REPO_DIR}/.git ] && [ \"$(git -C {REPO_DIR} remote get-url origin)\" != {q(source.clone_url)} ]; then",
        f"  rm -rf {REPO_DIR}",
        "fi",
        f"if [ ! -d {REPO_DIR}/.git ]; then",
        f"  rm -rf {REPO_DIR}.partial",
        # Partial clone: history and trees now, file contents on demand. Fast even for big repos.
        f"  git clone --quiet --filter=blob:none --no-checkout {q(source.clone_url)} {REPO_DIR}.partial",
        f"  mv {REPO_DIR}.partial {REPO_DIR}",
        "fi",
        f"cd {REPO_DIR}",
    ]
    if source.pr:
        branch = f"pr-{source.pr}"
        lines.append(f"git fetch --quiet --update-head-ok --filter=blob:none origin +refs/pull/{source.pr}/head:refs/heads/{branch}")
        if base:
            lines.append(f"git fetch --quiet --filter=blob:none origin +refs/heads/{q(base)}:refs/remotes/origin/{q(base)}")
        lines.append(f"git checkout --quiet --force {branch}")
        # The code before the PR: where it forked from its base. Not origin/<base>, which for a merged PR
        # already contains the change; GitHub's base.sha is the base tip the PR was opened against.
        fork_from = q(base_sha) if base_sha else (f"origin/{q(base)}" if base else "")
        if fork_from:
            lines.append(f"echo \"MERGE_BASE=$(git merge-base {fork_from} {branch} 2>/dev/null || true)\"")
    elif source.ref:
        lines.append(f"git fetch --quiet --filter=blob:none origin {q(source.ref)}")
        lines.append("git checkout --quiet --force --detach FETCH_HEAD")
    else:
        lines.append("git checkout --quiet --force \"$(git symbolic-ref --short HEAD)\"")
    lines.append("echo \"HEAD=$(git rev-parse HEAD)\"")
    lines.append("echo \"DEFAULT=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || true)\"")
    return "\n".join(lines)


async def _github_get(client, path: str, *, must_exist: bool = False) -> object | None:
    """An anonymous GitHub API call; None if it was refused (rate limit) or failed.

    With ``must_exist``, a 404 means the user's URL is wrong (or private) and fails the attach.
    """
    try:
        response = await client.get(f"https://api.{_GITHUB}{path}", params={"per_page": 100})
    except Exception as err:  # network trouble: details are optional
        activity.logger.warning("GitHub API %s failed: %s", path, err)
        return None
    if response.status_code == 404 and must_exist:
        raise ApplicationError(
            f"Pull request not found: {path.split('/repos/')[1]}. Only public repositories can be attached.",
            type="RepoNotPublic",
            non_retryable=True,
        )
    if response.status_code != 200:
        activity.logger.warning("GitHub API %s returned %s", path, response.status_code)
        return None
    return response.json()


def _clip(text: str | None, limit: int) -> str:
    text = (text or "").strip()
    return text if len(text) <= limit else text[:limit].rstrip() + "\n\n[…truncated]"


async def _pull_request_notes(source: RepoSource) -> tuple[dict | None, str]:
    """The pull request's details from GitHub's anonymous API, as markdown for repo.md."""
    import httpx

    repo = f"/repos/{source.owner}/{source.name}"
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "storyboard-studio"}
    async with httpx.AsyncClient(timeout=30, headers=headers, follow_redirects=True) as client:
        pr = await _github_get(client, f"{repo}/pulls/{source.pr}", must_exist=True)
        if not isinstance(pr, dict):
            return None, (
                "GitHub's anonymous API didn't answer (it allows 60 requests an hour), so the pull request's "
                "description and comments are missing. The code and its history are cloned; ask the user to "
                "paste the description if it matters.\n"
            )
        reviews = await _github_get(client, f"{repo}/pulls/{source.pr}/reviews") or []
        inline = await _github_get(client, f"{repo}/pulls/{source.pr}/comments") or []
        discussion = await _github_get(client, f"{repo}/issues/{source.pr}/comments") or []

    state = "merged" if pr.get("merged_at") else pr.get("state", "")
    out = [
        f"## Pull request #{source.pr}: {pr.get('title', '')}",
        "",
        f"- Author: {(pr.get('user') or {}).get('login', '?')}; {state}",
        f"- Merges {pr.get('head', {}).get('label', '?')} into {pr.get('base', {}).get('ref', '?')}",
        f"- {pr.get('commits', '?')} commits, {pr.get('changed_files', '?')} files, "
        f"+{pr.get('additions', '?')} −{pr.get('deletions', '?')}",
        f"- {pr.get('html_url', source.url)}",
        "",
        "### Description",
        "",
        _clip(pr.get("body"), 6000) or "(none)",
        "",
    ]
    reviews = [r for r in reviews if isinstance(r, dict) and (r.get("body") or "").strip()]
    if reviews:
        out += ["### Reviews", ""]
        for r in reviews[:30]:
            out += [f"**{(r.get('user') or {}).get('login', '?')}** ({r.get('state', '').lower()}):", "", _clip(r.get("body"), 1500), ""]
    inline = [c for c in inline if isinstance(c, dict)]
    if inline:
        out += ["### Review comments on the code", ""]
        for c in inline[:60]:
            line = c.get("line") or c.get("original_line") or "?"
            out += [f"**{(c.get('user') or {}).get('login', '?')}** on `{c.get('path', '?')}:{line}`:", "", _clip(c.get("body"), 1200), ""]
    discussion = [c for c in discussion if isinstance(c, dict)]
    if discussion:
        out += ["### Discussion", ""]
        for c in discussion[:40]:
            out += [f"**{(c.get('user') or {}).get('login', '?')}**:", "", _clip(c.get("body"), 1500), ""]
    return pr, "\n".join(out)


@activity.defn
async def attach_repo(request: AttachRepoRequest) -> RepoInfo:
    """Clone a public repository (or pull request) into the session's repo/ and write repo.md."""
    import modal

    source = request.source
    pr: dict | None = None
    pr_notes = ""
    if source.pr and source.owner:
        pr, pr_notes = await _pull_request_notes(source)
    base = (pr or {}).get("base", {}).get("ref") if pr else None

    sandbox = await modal.Sandbox.from_id.aio(request.sandbox_id)
    process = await sandbox.exec.aio(
        "bash", "-c", _clone_script(source, base, (pr or {}).get("base", {}).get("sha") if pr else None),
        workdir=request.session_dir, timeout=20 * 60
    )
    code = await process.wait.aio()
    stdout = await process.stdout.read.aio()
    stderr = await process.stderr.read.aio()
    if code != 0:
        detail = stderr.strip()[-1500:] or f"exit code {code}"
        if _NOT_PUBLIC.search(stderr):
            raise ApplicationError(
                f"Couldn't clone {source.label}: it doesn't exist or isn't public. ({detail})",
                type="RepoNotPublic",
                non_retryable=True,
            )
        raise RuntimeError(f"Couldn't clone {source.label}: {detail}")
    values = dict(line.split("=", 1) for line in stdout.splitlines() if "=" in line)
    head = values.get("HEAD", "")
    if source.pr and not base:  # no API answer: diff against the default branch
        base = values.get("DEFAULT", "").removeprefix("origin/") or None

    info = RepoInfo(
        label=source.label,
        url=source.url,
        head=head,
        ref=source.ref,
        pr=source.pr,
        pr_title=(pr or {}).get("title"),
        base=base,
        pr_branch=f"pr-{source.pr}" if source.pr else None,
        merge_base=values.get("MERGE_BASE") or None,
        merged=bool((pr or {}).get("merged")),
    )
    notes = _notes(info, pr_notes)
    write = await sandbox.exec.aio("bash", "-c", f"cat > {REPO_NOTES}", workdir=request.session_dir)
    write.stdin.write(notes)
    write.stdin.write_eof()
    await write.stdin.drain.aio()
    if await write.wait.aio() != 0:
        raise RuntimeError(f"Couldn't write {REPO_NOTES}: {await write.stderr.read.aio()}")
    activity.logger.info("Attached %s at %s in %s", source.label, head[:12], request.session_dir)
    return info


def _notes(info: RepoInfo, pr_notes: str) -> str:
    checked_out = (
        f"pull request #{info.pr}'s head (local branch `{info.pr_branch}`)" if info.pr
        else f"`{info.ref}`" if info.ref
        else "the default branch"
    )
    out = [
        "# Attached codebase",
        "",
        f"- Source: {info.url}",
        f"- Cloned to `{REPO_DIR}/`, checked out at {checked_out}, commit `{info.head[:12]}`.",
        "- Partial clone: file contents download on demand, so prefer targeted commands over walking all history.",
        "",
    ]
    if info.pr:
        range_ = f"{info.merge_base[:12]}..{info.pr_branch}" if info.merge_base else (
            f"origin/{info.base}...{info.pr_branch}" if info.base else f"{info.pr_branch}"
        )
        out += [
            "## Seeing the change",
            "",
        ]
        if info.merge_base:
            merged = (
                f" The PR is merged, so `origin/{info.base}` already contains the change: never use it for the before."
                if info.merged else ""
            )
            out += [
                f"- Before the PR: commit `{info.merge_base}` (its merge-base).{merged} The old version of a file:",
                f"  `git -C {REPO_DIR} show {info.merge_base[:12]}:path/to/file.py > code/file.before.py`",
            ]
        out += [
            f"- Files changed: `git -C {REPO_DIR} diff --stat {range_}`",
            f"- The full diff: `git -C {REPO_DIR} diff {range_}` (add `-- <path>` for one file)",
            f"- Its commits: `git -C {REPO_DIR} log --oneline {range_.replace('...', '..')}`",
            "",
        ]
    if pr_notes:
        out.append(pr_notes)
    return "\n".join(out) + "\n"
