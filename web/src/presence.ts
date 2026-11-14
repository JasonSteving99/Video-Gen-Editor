import {useEffect, useRef, useState} from 'react';

/**
 * Whether someone is using this tab. Connections to the session's sandbox (the project's live
 * stream, the embedded player and its reload socket) count as activity on Modal and would keep the
 * sandbox running, and billing, for as long as the tab stays open. So the project page holds them
 * only while the tab is visible and in use: hidden for `hiddenGraceMs`, or visible with no input
 * for `idleMs`, and it lets go; the next input or return to the tab picks up again.
 */
export function usePresence({hiddenGraceMs = 30_000, idleMs = 10 * 60_000} = {}): 'active' | 'away' {
  const [state, setState] = useState<'active' | 'away'>(document.visibilityState === 'visible' ? 'active' : 'away');
  const lastInput = useRef(Date.now());

  useEffect(() => {
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    const wakeUp = () => {
      lastInput.current = Date.now();
      setState((s) => (s === 'active' || document.visibilityState !== 'visible' ? s : 'active'));
    };
    const onVisibility = () => {
      clearTimeout(hiddenTimer);
      if (document.visibilityState === 'visible') wakeUp();
      else hiddenTimer = setTimeout(() => setState('away'), hiddenGraceMs);
    };
    let lastMove = 0;
    const onMove = () => {
      // Pointer moves are frequent; a few a minute are plenty to count as present.
      if (Date.now() - lastMove > 5000) {
        lastMove = Date.now();
        wakeUp();
      }
    };
    const idleCheck = setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - lastInput.current > idleMs) setState('away');
    }, 15_000);
    const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const e of inputs) window.addEventListener(e, wakeUp, {passive: true});
    window.addEventListener('pointermove', onMove, {passive: true});
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(hiddenTimer);
      clearInterval(idleCheck);
      for (const e of inputs) window.removeEventListener(e, wakeUp);
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hiddenGraceMs, idleMs]);

  return state;
}
