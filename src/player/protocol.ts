// Messages between the web app and the player page it embeds from the session's sandbox.
// The player runs on the sandbox's origin because it compiles the agent's scenes there.

/** Web app → player. */
export type PlayerCommand =
  | {type: 'seek'; frame: number}
  | {type: 'play'}
  | {type: 'pause'}
  | {type: 'toggle'}
  | {type: 'lyrics'; show: boolean};

/** Player → web app. */
export type PlayerEvent =
  | {type: 'ready'; durationInFrames: number; fps: number; width: number; height: number}
  | {type: 'empty'}
  | {type: 'frame'; frame: number}
  | {type: 'play'}
  | {type: 'pause'}
  | {type: 'errors'; errors: string[]};

export const PLAYER_SOURCE = 'storyboard-studio-player';
export const APP_SOURCE = 'storyboard-studio-app';

export type Envelope<T> = T & {source: string};
