import type {HarnessMessage, ToolPart} from '@temporalio/agent-harness-client';
import type {ProjectState} from '@studio/runtime/types';
import type {Director} from './harness';

/** Where the director is working right now, read from its live tool calls. */
export interface DirectorAt {
  area: 'storyboard' | 'script' | 'video' | 'files';
  panelId?: string;
  /** What it's doing, as a short phrase: "Drawing frame 2". */
  doing: string;
}

const ACTIVE: ToolPart['state'][] = ['requested', 'running', 'awaiting_callback', 'approved'];

export function directorAt(messages: readonly HarnessMessage<Director>[], project: ProjectState | null): DirectorAt | null {
  const running = [...messages].reverse().find((m) => m.status === 'running');
  if (!running) return null;
  const tools = running.parts.filter((p): p is ToolPart => p.type === 'tool');
  const tool = [...tools].reverse().find((t) => ACTIVE.includes(t.state));
  if (!tool) return {area: 'files', doing: tools.length ? 'Thinking about the next step' : 'Thinking'};
  return place(tool, project);
}

function place(tool: ToolPart, project: ProjectState | null): DirectorAt {
  const input = tool.input as Record<string, unknown>;
  const path = typeof input.path === 'string' ? input.path : '';
  const command = typeof input.command === 'string' ? input.command : '';
  const panels = project?.storyboard?.panels ?? [];
  const frameNo = (id: string) => panels.findIndex((p) => p.id === id) + 1;
  const writing = tool.toolName === 'write_file' || tool.toolName === 'edit_file';

  const svg = /^storyboard\/([^/]+)\.svg$/.exec(path);
  if (svg) {
    const n = frameNo(svg[1]);
    return {area: 'storyboard', panelId: svg[1], doing: `${writing ? 'Drawing' : 'Looking at'} frame ${n || ''}`.trim()};
  }
  if (path === 'storyboard.json') return {area: 'storyboard', doing: writing ? 'Editing the storyboard' : 'Reading the storyboard'};
  if (path === 'script.json') return {area: 'script', doing: writing ? 'Writing the script' : 'Reading the script'};
  const scene = /^scenes\/([^/.]+)\.\w+$/.exec(path);
  if (scene) {
    const panelId = project?.timeline?.segments.find((s) => s.scene === scene[1])?.panelId;
    const title = panels.find((p) => p.id === panelId)?.title;
    return {area: 'video', panelId, doing: `${writing ? 'Animating' : 'Reading'} ${title ? `“${title}”` : scene[1]}`};
  }
  if (path === 'timeline.json') return {area: 'video', doing: writing ? 'Editing the timeline' : 'Reading the timeline'};
  if (/\.render\/.*\.(png|jpe?g)$/.test(path)) return {area: 'video', doing: 'Checking a rendered frame'};
  if (command.includes('still.ts')) return {area: 'video', doing: 'Rendering frames to check'};
  if (command.includes('render.ts')) return {area: 'video', doing: 'Rendering the video'};
  if (tool.toolName === 'show_user') return {area: 'files', doing: 'Showing you something'};
  if (path.startsWith('media/')) return {area: 'files', doing: 'Looking at your media'};
  return {area: 'files', doing: tool.toolName === 'shell' ? 'Running a command' : 'Working on the files'};
}
