import { useCallback, useEffect, useRef, useState } from 'react';
import type { PinApi, Profile, Run } from './api';
import { privateChatVisible } from './privateChat';

/** Fired by the desktop bridge when the Mac app's main window is closed. */
export const windowClosingEvent = 'pin-window-closing';

/**
 * The private chat switch and the end of a private chat. Leaving the chat in any way ends it: the caller ends it on
 * a new chat, another conversation or another section; closing or reloading the window ends it here. The server
 * erases chats nobody ended after their idle limit, and on sign-out.
 */
export function usePrivateChat(api: PinApi, profile: Profile | undefined, conversationId: string, runs: Run[]) {
  const [on, setOn] = useState(false);
  const open = runs.length > 0 && runs.every(run => run.private) ? conversationId : '';
  const openRef = useRef(open);
  openRef.current = open;
  const visible = privateChatVisible(profile?.privateChat);
  // The workspace turned it off (or the person lost every private route): the switch goes with it.
  useEffect(() => {
    if (!visible) setOn(false);
  }, [visible]);
  useEffect(() => {
    const leave = () => {
      if (openRef.current) api.endPrivateChatOnUnload(openRef.current);
      openRef.current = '';
    };
    window.addEventListener('pagehide', leave);
    window.addEventListener(windowClosingEvent, leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      window.removeEventListener(windowClosingEvent, leave);
    };
  }, [api]);
  /** Ends the open private chat, if any. The server erases its content; nothing is kept to show afterwards. */
  const end = useCallback(async () => {
    const id = openRef.current;
    openRef.current = '';
    if (id) await api.post(`/private-chats/${id}/end`).catch(() => undefined);
    return Boolean(id);
  }, [api]);
  return { on: on && visible, setOn, open, end, visible };
}
