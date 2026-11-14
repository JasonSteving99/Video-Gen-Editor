// Shared data model. The agent writes storyboard.json and timeline.json in this shape;
// the app, the player, and the renderer all read them.

/** How the frame is split between the recorded camera and the generated animation. */
export type Layout =
  | 'camera' // camera full frame
  | 'animation' // animation only (any take plays as voiceover)
  | 'pip' // animation full frame with a camera thumbnail
  | 'split'; // animation on the left, camera on the right

export type PipCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export type TransitionType = 'cut' | 'fade' | 'slide' | 'wipe' | 'zoom' | 'morph';

export interface StoryboardPanel {
  id: string;
  title: string;
  layout: Layout;
  durationSec: number;
  /** Words spoken on camera or as voiceover. */
  narration: string;
  /** What the viewer sees. */
  visual: string;
  /** How things move. */
  motion?: string;
  /** Transition into this panel. */
  transition?: TransitionType;
  /** Path to an SVG frame, relative to the project folder (for example "storyboard/p1.svg"). */
  image?: string;
  /** IDs of media (uploads, screen recordings) this panel uses. */
  media?: string[];
}

export interface Storyboard {
  title: string;
  logline?: string;
  /** Overall visual direction: palette, type, motion language. */
  style?: string;
  panels: StoryboardPanel[];
}

/** One spoken line. Lines play back to back; their timing drives the teleprompter and the animations. */
export interface ScriptLine {
  id: string;
  /** The storyboard panel this line is spoken over. */
  panelId?: string;
  /** "transition" for words spoken while one panel hands over to the next. */
  kind?: 'scene' | 'transition';
  text: string;
  /** How long speaking the line takes. Defaults to the script's pace. */
  durationSec?: number;
  /** Silence after the line, for example to let an animation land. Default 0.3. */
  pauseAfterSec?: number;
  /** What happens on screen while this line is spoken, and on which word. */
  cue?: string;
}

export interface Script {
  /** Default speaking pace for lines without durationSec. Default 150. */
  wordsPerMinute?: number;
  /** Seconds between the end of the teleprompter countdown and the first word. Default 0.5. */
  leadInSec?: number;
  lines: ScriptLine[];
}

export interface Segment {
  id: string;
  panelId?: string;
  layout: Layout;
  durationInFrames: number;
  /** File name in scenes/ without extension, such as "Intro". Required unless layout is "camera"; on "camera" it is drawn as a transparent overlay above the speaker. */
  scene?: string;
  /**
   * Speaker take ID from media/takes.json (camera shows video, voice plays audio), or "auto" for the newest
   * teleprompter take that covers this segment's panel. Script-synced timelines treat a missing take as "auto".
   */
  take?: string;
  /** Frame inside the take where this segment starts. Omit to keep the take's clock (see sourceStart). */
  takeStartFrame?: number;
  /** A video take (screen recording or upload) shown in the visual area, under the scene if there is one. */
  screen?: string;
  /** Frame inside the screen take where this segment starts. Omit to keep the take's clock. */
  screenStartFrame?: number;
  /** Volume of the screen take's own audio. Default: 0 when the segment has a speaker take, else 1. */
  screenVolume?: number;
  /** How the screen take fills the visual area. Default "contain". */
  screenFit?: 'contain' | 'cover';
  pipCorner?: PipCorner;
  /** Camera thumbnail width as a fraction of the frame width ("pip" layout). The user sets it by dragging in the player. */
  pipSize?: number;
  /** Transition into this segment; it overlaps the end of the previous segment. */
  transition?: {type: TransitionType; durationInFrames: number};
}

export interface Timeline {
  fps: number;
  width: number;
  height: number;
  /** Background color behind everything. */
  background?: string;
  segments: Segment[];
  /**
   * Size segments from script.json instead of durationInFrames: each segment starts where its panel's first
   * line starts, and the last one ends with the script. Used with one full take recorded on the teleprompter.
   */
  syncToScript?: boolean;
  /** Optional music bed: a take ID or a file in media/. */
  music?: {src: string; volume?: number};
}

export interface Take {
  id: string;
  /** camera: the speaker (video + voice). voice: audio only. screen: any other video, recorded or uploaded. */
  kind: 'camera' | 'voice' | 'screen';
  file: string;
  durationSec: number;
  source?: 'recording' | 'upload';
  panelId?: string;
  label?: string;
  /** What the user says the clip is, for the agent. */
  note?: string;
  hasAudio?: boolean;
  width?: number;
  height?: number;
  /** Recorded on the teleprompter: the take's time 0 is this script time. */
  scriptStartSec?: number;
  scriptEndSec?: number;
  /** Panels the teleprompter take covers. */
  panelIds?: string[];
  /** Takes recorded at the same moment (screen + camera) share a group and a clock. */
  syncGroup?: string;
  /** Older full-script takes; same as scriptStartSec 0. */
  fullTake?: boolean;
  /** Teleprompter takes: when each script word was actually said, found by transcribing the take. */
  alignment?: TakeAlignment;
  createdAt: string;
}

export interface TakeAlignment {
  status: 'running' | 'done' | 'failed';
  error?: string;
  /** Share of the script's words that were heard in the take, 0 to 1. */
  matched?: number;
  /** The lines the take covers. Times are seconds in the take; text is the line as it was aligned. */
  lines?: {id: string; text: string; words: {start: number; end: number}[]}[];
}

export type CommentTarget =
  | {kind: 'panel'; panelId: string}
  | {kind: 'frame'; frame: number}
  | {kind: 'range'; startFrame: number; endFrame: number}
  | {kind: 'line'; lineId: string}
  | {kind: 'general'};

export interface Comment {
  id: string;
  target: CommentTarget;
  text: string;
  resolved: boolean;
  createdAt: string;
}

export type Phase = 'storyboard' | 'script' | 'video';

export interface ProjectMeta {
  id: string;
  name: string;
  createdAt: string;
  phase: Phase;
  storyboardApprovedAt?: string;
  scriptApprovedAt?: string;
  sessionId?: string;
  /** When the agent's last turn started; takes recorded after it are announced on the next turn. */
  lastTurnAt?: string;
  /** The prompt of a turn still in progress. It survives a server restart so the turn can be retried. */
  pendingTurn?: {prompt: string; retried?: boolean};
}

export interface ChatEntry {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'error' | 'system';
  text: string;
  createdAt: string;
}

export interface ProjectState {
  meta: ProjectMeta;
  storyboard: Storyboard | null;
  timeline: Timeline | null;
  script: Script | null;
  takes: Take[];
  comments: Comment[];
  chat: ChatEntry[];
  renders: string[];
  /** Scene files in scenes/ with their modification time, so the app reloads edited scenes. */
  scenes: {name: string; file: string; mtime: number}[];
  /** Files the agent wrote that do not parse, with the error. */
  problems: string[];
  running: boolean;
}

export interface SceneProps {
  durationInFrames: number;
  /** Timeline frame where this scene's segment starts. */
  startFrame: number;
  /**
   * The frame, relative to this scene's start, where a script word is spoken: at('l3', 'cache') or at('l3', 2).
   * Without a word, the line's first word. Throws for unknown lines or words.
   */
  at: (lineId: string, word?: string | number) => number;
}

export type SceneComponent = React.ComponentType<SceneProps>;
