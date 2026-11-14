import {useEffect} from 'react';

/** Something the agent asked to show (show_user), or the user picked. `nonce` makes repeats count. */
export interface Focus {
  view: 'storyboard' | 'script' | 'video' | 'media';
  panelId?: string | null;
  lineId?: string | null;
  frame?: number | null;
  nonce: number;
}

/** Scroll the element marked with `data-<attr>="<id>"` into view and flash it. */
export function useFlash(attr: 'panel-id' | 'line-id', id: string | null | undefined, nonce: number | undefined) {
  useEffect(() => {
    if (!id) return;
    // After the view has rendered its items.
    const timer = setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`[data-${attr}="${CSS.escape(id)}"]`);
      if (!el) return;
      el.scrollIntoView({behavior: 'smooth', block: 'center'});
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
    }, 80);
    return () => clearTimeout(timer);
  }, [attr, id, nonce]);
}
