import {useCallback, useEffect, useState, type RefObject} from 'react';
import {APP_SOURCE, PLAYER_SOURCE, type Envelope, type PlayerCommand, type PlayerEvent} from '@studio/player/protocol';

export interface RemotePlayer {
  /** What the player is showing: null until it reports, 'empty' with no timeline yet. */
  info: Extract<PlayerEvent, {type: 'ready'}> | 'empty' | null;
  frame: number;
  playing: boolean;
  errors: string[];
  send: (command: PlayerCommand) => void;
  seek: (frame: number) => void;
}

/** Drive the player page embedded from the session's sandbox (see src/player/protocol.ts). */
export function useRemotePlayer(iframe: RefObject<HTMLIFrameElement | null>): RemotePlayer {
  const [info, setInfo] = useState<RemotePlayer['info']>(null);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    const onMessage = (e: MessageEvent<Envelope<PlayerEvent>>) => {
      if (e.source !== iframe.current?.contentWindow || e.data?.source !== PLAYER_SOURCE) return;
      const m = e.data;
      if (m.type === 'ready') setInfo({type: 'ready', durationInFrames: m.durationInFrames, fps: m.fps, width: m.width, height: m.height});
      else if (m.type === 'empty') setInfo('empty');
      else if (m.type === 'frame') setFrame(m.frame);
      else if (m.type === 'play') setPlaying(true);
      else if (m.type === 'pause') setPlaying(false);
      else if (m.type === 'errors') setErrors(m.errors);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [iframe]);

  const send = useCallback(
    (command: PlayerCommand) => iframe.current?.contentWindow?.postMessage({...command, source: APP_SOURCE}, '*'),
    [iframe],
  );
  const seek = useCallback(
    (f: number) => {
      setFrame(Math.round(f));
      send({type: 'seek', frame: f});
    },
    [send],
  );
  return {info, frame, playing, errors, send, seek};
}
