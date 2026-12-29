import { useEffect, type RefObject } from 'react';
import { native } from '../api';

// Native Settings window follows its content: tabs plus pane. Rust clamps the height; the pane scrolls past that.
export function useFitWindow(
  enabled: boolean,
  content: RefObject<HTMLElement | null>,
  tabs?: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const body = content.current;
    if (!enabled || !body) return;
    let last = 0;
    const fit = () => {
      const height = Math.ceil(body.offsetHeight + (tabs?.current?.offsetHeight ?? 0));
      if (height === last) return;
      last = height;
      void native('resize_settings', { height }).catch(() => {});
    };
    const observer = new ResizeObserver(fit);
    observer.observe(body);
    if (tabs?.current) observer.observe(tabs.current);
    fit();
    return () => observer.disconnect();
  }, [enabled, content, tabs]);
}
