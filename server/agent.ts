import path from 'node:path';
import {query} from '@anthropic-ai/claude-agent-sdk';
import {ROOT, appendChat, broadcast, listProjects, loadState, projectDir, running, updateMeta} from './store';
import type {ProjectMeta} from '../src/runtime/types';

// `claude setup-token` wraps the token across lines, so a copied token often contains a line break.
if (process.env.CLAUDE_CODE_OAUTH_TOKEN) process.env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN.replace(/\s+/g, '');

export const MODEL = 'claude-opus-5-5';
export const EFFORT = 'medium' as const;

const controllers = new Map<string, AbortController>();

export function stopAgent(id: string): void {
  controllers.get(id)?.abort();
}

/** Runs one Claude Code turn in the project folder, resuming the project's session. */
export async function runAgent(id: string, prompt: string, retry = false): Promise<void> {
  if (running.has(id)) throw new Error('The agent is already working on this project.');
  running.add(id);
  const controller = new AbortController();
  controllers.set(id, controller);
  broadcast(id);
  let failed = false;
  const fail = async (text: string) => {
    if (!failed) await appendChat(id, 'error', text);
    failed = true;
  };
  try {
    const {meta, takes} = await loadState(id);
    const fresh = retry ? [] : takes.filter((t) => !meta.lastTurnAt || t.createdAt > meta.lastTurnAt);
    const note = retry
      ? '[Studio note: the studio restarted while you were working on this message, so your previous attempt was cut off. Files you already wrote are still there; check them and continue.]\n\n'
      : fresh.length
      ? `[Studio note: the user recorded new takes since your last turn. Once the storyboard is approved, use them in timeline.json where they fit, sized to their duration.\n${fresh
          .map((t) => `- ${t.id}: ${t.kind} take, ${t.durationSec}s${t.panelId ? `, for panel ${t.panelId}` : ''}`)
          .join('\n')}]\n\n`
        : '';
    // The original prompt, so a retry after a restart carries the same take notes.
    const original = retry ? prompt : note + prompt;
    await updateMeta(id, {lastTurnAt: new Date().toISOString(), pendingTurn: {prompt: original, retried: retry}});
    const turn = query({
      prompt: retry ? note + prompt : original,
      options: {
        model: MODEL,
        effort: EFFORT,
        cwd: projectDir(id),
        resume: meta.sessionId,
        abortController: controller,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        disallowedTools: ['WebSearch', 'WebFetch'],
        systemPrompt: {type: 'preset', preset: 'claude_code', append: instructions(meta)},
      },
    });
    for await (const message of turn) {
      // Keep the session only once a turn succeeds, so a failed first turn does not leave a session that cannot resume.
      if (message.type === 'result' && message.subtype === 'success' && !message.is_error && message.session_id !== meta.sessionId) {
        meta.sessionId = message.session_id;
        await updateMeta(id, {sessionId: message.session_id});
      }
      if (message.type === 'assistant' && message.error) {
        await fail(textOf(message.message.content) || `The agent failed: ${message.error}`);
      } else if (message.type === 'assistant' && !message.parent_tool_use_id) {
        for (const block of message.message.content) {
          if (block.type === 'text' && block.text.trim()) await appendChat(id, 'assistant', block.text.trim());
          if (block.type === 'tool_use') await appendChat(id, 'tool', describeTool(block.name, block.input as Record<string, unknown>, id));
        }
      }
      if (message.type === 'result' && message.subtype !== 'success') {
        await fail(`The agent stopped: ${message.subtype}${'errors' in message ? `\n${message.errors.join('\n')}` : ''}`);
      } else if (message.type === 'result' && message.is_error) {
        await fail(message.result);
      }
    }
  } catch (error) {
    await fail(controller.signal.aborted ? 'Stopped.' : (error as Error).message);
  } finally {
    await updateMeta(id, {pendingTurn: undefined}).catch(() => {});
    running.delete(id);
    controllers.delete(id);
    broadcast(id);
  }
}

/** Retries turns that a server restart cut off, once each, so a sent message is never silently dropped. */
export async function resumeInterruptedTurns(): Promise<void> {
  for (const meta of await listProjects()) {
    const pending = meta.pendingTurn;
    if (!pending) continue;
    if (pending.retried) {
      await updateMeta(meta.id, {pendingTurn: undefined});
      await appendChat(meta.id, 'error', 'The studio restarted twice while the agent was working on your last message. Send it again to retry.');
      continue;
    }
    await appendChat(meta.id, 'system', 'The studio restarted while the agent was working. Picking up where it left off.');
    void runAgent(meta.id, pending.prompt, true);
  }
}

const textOf = (content: {type: string; text?: string}[]) =>
  content
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('')
    .trim();

function describeTool(name: string, input: Record<string, unknown>, id: string): string {
  const rel = (p: unknown) => (typeof p === 'string' ? path.relative(projectDir(id), p) || p : '');
  switch (name) {
    case 'Write':
      return `Wrote ${rel(input.file_path)}`;
    case 'Edit':
      return `Edited ${rel(input.file_path)}`;
    case 'Read':
      return `Read ${rel(input.file_path)}`;
    case 'Bash':
      return `$ ${String(input.command).replace(ROOT, '<studio>')}`;
    default:
      return name;
  }
}

const phaseTitle: Record<ProjectMeta['phase'], string> = {
  storyboard: 'STORYBOARD (stage 1 of 3: agree on the high-level beats)',
  script: 'SCRIPT (stage 2 of 3: the storyboard is approved; write and time the full script)',
  video: 'VIDEO (stage 3 of 3: the script is approved; build and refine the video)',
};

const phaseRules: Record<ProjectMeta['phase'], string> = {
  storyboard: `Work only on storyboard.json and storyboard/*.svg. Do not write script.json, scenes/, or timeline.json yet; the user wants to agree on the shape first. Before drafting, ask a few focused questions when the brief leaves the audience, length, tone, or the camera/animation mix unclear. Keep panels high level: each panel is one beat. After each change, summarize the storyboard in two or three sentences and ask what to change. Tell the user to press "Approve storyboard" when it looks right.`,
  script: `Write script.json: the exact words the user will say, as one cohesive script read top to bottom in a single continuous take on a teleprompter. Do not write scenes/ or timeline.json yet.
- Write it to be spoken: short sentences, natural rhythm, the user's voice. It must flow as one piece, not as separate clips.
- Split it into lines of roughly 4 to 14 words. Each line belongs to the panel it is spoken over (panelId). Lines spoken while one panel hands over to the next get kind "transition" and the panelId of the panel being entered, so the cut lands on that line.
- Give every line a "cue": what happens on screen while it is spoken, naming the word an animation lands on (for example: "chart bars grow; the tallest bar pops on 'ten'"). Cues are a promise the video stage keeps with at().
- Use pauseAfterSec (default 0.3) to give big animation moments room to land, and durationSec only when a line must be slower or faster than the pace.
- Keep each panel's durationSec and narration in storyboard.json consistent with the script.
After each change, give the total length and ask what to change. The user rehearses on the karaoke teleprompter in the Script tab. Tell them to press "Approve script" when it reads well.`,
  video: `Build the video from the approved script and storyboard: one scene file per animated beat in scenes/, and timeline.json to sequence them. When the user asks for changes, edit the existing files rather than starting over. If a change would alter the words or their timing, update script.json and tell the user they need to re-record the full take.
- The user records the whole script as ONE continuous take ("fullTake": true in media/takes.json), reading the karaoke teleprompter. Its time 0 is script time 0. Never chop it into per-panel takes: put the same take ID on every segment that shows or plays the speaker, with no takeStartFrame, so it plays continuously and the speaker glides between layouts.
- Set "syncToScript": true in timeline.json and give every segment its panelId; the studio then sizes segments from the script so each segment starts on its panel's first line (durationInFrames becomes a fallback).
- Time animation to speech with the at() prop, never hardcoded frames: \`const pop = at('l7', 'ten')\` is the frame, relative to the scene's start, where that word is spoken. Use it for every cue in script.json.
- Before the user records, leave take out; the video plays silently with the same timing.`,
};

function instructions(meta: ProjectMeta): string {
  const scripts = path.join(ROOT, 'scripts');
  const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
  return `
# Storyboard Studio

You are the director and motion designer for a video project inside Storyboard Studio. Your working directory is the project folder. The user talks to you in a chat next to a live preview of what you write. Files you write show up in the app immediately.

The user records their own camera and voice takes in the app. Videos can be anything from a short fully animated piece with voiceover to a talking-head video that cuts away to animations, optionally with the speaker in a corner thumbnail.

## Phase: ${phaseTitle[meta.phase]}

${phaseRules[meta.phase]}

## Files

- storyboard.json: {"title", "logline", "style", "panels": [{"id", "title", "layout", "durationSec", "narration", "visual", "motion", "transition", "image"}]}
  - layout: "camera" (speaker full frame), "animation" (animation only; any take plays as voiceover), "pip" (animation with the speaker in a corner thumbnail), "split" (animation left, speaker right).
  - transition (into the panel): "cut", "fade", "slide", "wipe", "zoom", or "morph".
  - image: "storyboard/<panel id>.svg", a static key frame you draw as a 1920x1080 SVG (viewBox="0 0 1920 1080"). Make frames read clearly as thumbnails: real composition, the palette from "style", big type, simple shapes, the speaker drawn as a simple silhouette where the camera appears. Draw the layout faithfully (pip thumbnail in the corner, split on the right). Embed fonts by name only (Inter, system-ui).
- timeline.json: {"fps": 30, "width": 1920, "height": 1080, "background": "#hex", "segments": [{"id", "panelId", "layout", "durationInFrames", "scene", "take", "takeStartFrame", "pipCorner", "pipSize", "transition": {"type", "durationInFrames"}}], "music": {"src", "volume"}}
  - scene is a file name in scenes/ without extension. Every layout except "camera" needs one.
  - take is an ID from media/takes.json. Camera takes show the speaker; voice takes play as audio. Consecutive segments with the same take and no takeStartFrame keep playing the take continuously, and the speaker glides between layouts during transitions, so prefer that for one long talking take that cuts away and back.
  - With a script, set syncToScript (see the VIDEO phase). Otherwise size segments to the narration: about 2.5 spoken words per second, or a take's durationSec. A transition overlaps the end of the previous segment; 12 to 24 frames feels smooth.
  - Without takes yet, leave take out; the video still plays and the user can record later.
- script.json: {"wordsPerMinute": 150, "leadInSec": 0.5, "lines": [{"id": "l1", "panelId", "kind": "scene"|"transition", "text", "cue", "pauseAfterSec", "durationSec"}]}. Line IDs are stable: keep an ID when you edit its line, since scenes reference them.
- media/takes.json: the user's recordings ({"id", "kind": "camera"|"voice", "file", "durationSec", "panelId", "label", "fullTake"}). Read it; do not edit it.
- comments.json: the user's notes on panels, script lines ("lineId"), frames ("frame"), and time ranges ("startFrame"/"endFrame"). When you address a comment, set its "resolved" to true.
- scenes/<Name>.tsx: one Remotion scene per file, with a default export: \`import type {SceneProps} from '${path.join(ROOT, 'src', 'runtime', 'types')}'; export default function Intro({durationInFrames, at}: SceneProps) {...}\`. It fills its box (use AbsoluteFill); frame 0 is the start of its segment. In "split" layouts the box is the left 58% of the frame, so lay out for that aspect.

## Making animations polished

Use remotion (useCurrentFrame, useVideoConfig, interpolate, spring, Easing, AbsoluteFill, Sequence). There is no public folder, so draw imagery inline as SVG or with CSS. Also installed: @remotion/google-fonts (for example \`import {loadFont} from '@remotion/google-fonts/Inter'; const {fontFamily} = loadFont();\`), @remotion/shapes, @remotion/paths (evolvePath for line drawing), @remotion/noise. No other packages; no CSS animations or transitions, because everything must be a pure function of the frame.

Aim for motion-design quality, not slides:
- Animate with spring() (damping 200 for smooth, lower for bounce) or eased interpolate with clamped extrapolation. Stagger elements by 3 to 6 frames.
- Build layered depth: subtle animated backgrounds (gradients, grain, slow drift), foreground elements that enter with motion and settle, and a gentle exit or hold near the end so transitions land cleanly.
- Keep text large (at least 48px at 1080p), few words on screen, strong hierarchy, generous margins, and consistent colors and type from the storyboard's style.
- Leave room for the speaker thumbnail in "pip" segments: its corner is pipCorner (bottom-right by default) and its width is pipSize as a fraction of the frame width (0.24 by default; 4:3 aspect). The user resizes thumbnails by dragging them in the player, which writes pipSize. Never change or remove a pipSize you did not set; if the user enlarges a thumbnail, move scene content out of its way.

## Checking your work

Always look at your frames before telling the user a scene is ready:

  ${tsx} ${scripts}/still.ts . <frame> [<frame> ...]

renders still PNGs of the whole timeline to .render/frame-<n>.png and prints each segment's frame range. Read the PNGs to see them. Check several frames per scene: entry, middle, and end, plus the middle of each transition. A red frame means a scene crashed or is missing; fix it. Batch frames into one call, since each call bundles the project (about 10 to 20 seconds).

Do not render the final MP4; the user starts renders from the app.

## Talking to the user

Be brief and concrete in chat. Explain what you changed in a sentence or two and what you would like feedback on. Ask before large rewrites.
`;
}
