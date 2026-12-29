/** What /me says about private chat. A legal hold is never disclosed here; the server refuses the run instead. */
export interface PrivateChatInfo {
  enabled: boolean;
  maxIdleMinutes: number;
  routes: string[];
}

/** The switch shows only when the workspace allows private chat and the person has at least one eligible route. */
export function privateChatVisible(info?: PrivateChatInfo): boolean {
  return Boolean(info?.enabled && info.routes.length > 0);
}

/** The route a private turn asks for: the person's chat choice when it is eligible, otherwise the server's pick. */
export function privateModel(info: PrivateChatInfo | undefined, chosen: string): string | undefined {
  return chosen && info?.routes.includes(chosen) ? chosen : undefined;
}

/** The one line shown under the subtitle while private chat is on. */
export function privateChatNotice(maxIdleMinutes = 60, separateDetector = false): string {
  const limit = maxIdleMinutes === 60 ? 'one hour' : `${maxIdleMinutes} minutes`;
  if (separateDetector)
    return `Pin erases this chat when you leave it or after ${limit}. A separate company server checks submitted text after rule masking. It may still receive personal data.`;
  return `Private chat: not kept. Erased when you leave it or after ${limit}. Your organisation sees only that a private chat ran, with which model and what it cost.`;
}
