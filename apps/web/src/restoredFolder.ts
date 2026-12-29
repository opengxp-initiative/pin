import { useEffect } from 'react';
import { native, nativeAvailable, type PinApi } from './api';
import type { LocalFile } from './DocumentFolder';
import type { NativeStatus } from './proposalBinding';
import { pickRestored } from './folderRestore';
import type { WorkspaceState } from './useWorkspace';

/**
 * The desktop app restores folders from their saved sandbox access when it connects; this shows the restored
 * folder in Documents after a relaunch instead of asking for it again. Nothing is renewed or created here.
 */
export function useRestoredFolder(api: PinApi, state: WorkspaceState) {
  const { grant, setGrant, setLocalFiles } = state;
  useEffect(() => {
    if (!nativeAvailable || grant) return;
    let live = true;
    api
      .connectNative()
      .then(() => native<NativeStatus>('native_status'))
      .then(async status => {
        const restored = pickRestored(status);
        if (!live || !restored) return;
        setGrant(restored);
        setLocalFiles(await native<LocalFile[]>('list_files', { grantId: restored.grantId }));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [api, state.profile?.actor.id]);
}
