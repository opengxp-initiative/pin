import { isActiveRun } from '@pin/core';
import { interfaceSounds } from './sounds';
import { followRun } from './followRun';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isConnectionError } from './errors';
import { message, type Conversation, type Profile, type RunDetail, PinApi } from './api';
import { SavedNotice } from './files';
import { liveText } from './UnfinishedRun';
import { loadChoices, saveChoices, modelChoiceKey } from './modelChoice';
import { useRecents } from './useRecents';
import { usePrivateChat } from './usePrivateChat';
import { privateModel } from './privateChat';
import { assistantPreset } from './models';
import type { Mode } from '@pin/core';
export function useWorkspace(api: PinApi) {
  const detailRequest = useRef(0);
  const selection = useRef(0);
  // The run the view is on; actions refresh this, not whatever a stale closure saw.
  const currentRunId = useRef('');
  const [profile, setProfile] = useState<Profile>();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState('');
  const [chatDraftRevision, setChatDraftRevision] = useState(0);
  const [runs, setRuns] = useState<RunDetail['run'][]>([]);
  const [detail, setDetail] = useState<RunDetail>();
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState('');
  const [grant, setGrant] = useState<{ grantId: string; label: string; expiresAt: string; deviceId: string }>();
  const [localFiles, setLocalFiles] = useState<{ relativePath: string; size: number; format: string }[]>([]);
  const [pendingWork, setPendingWork] = useState(0);
  const [choices, setChoices] = useState(loadChoices);
  const recents = useRecents(api, conversations, detail?.run);
  const privateChat = usePrivateChat(api, profile, conversationId, runs);
  // Settings (another window or a sheet) can change the choice; follow it.
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === modelChoiceKey || event.key === null) setChoices(loadChoices());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const [presets, setPresets] = useState<Partial<Record<Mode, string>>>({});
  // Only a connection problem offers "Reconnect".
  function fail(error: unknown) {
    setError(message(error));
    setOffline(isConnectionError(error));
  }
  const refreshProfile = useCallback(async () => {
    const profile = await api.get<Profile>('/me');
    setProfile(profile);
  }, [api]);
  const refreshConversations = useCallback(
    async () => setConversations(await api.get<Conversation[]>('/conversations')),
    [api],
  );
  const refreshDetail = useCallback(
    async (id?: string) => {
      if (!id) return;
      const request = ++detailRequest.current;
      currentRunId.current = id;
      const next = await api.get<RunDetail>(`/runs/${id}`);
      if (request !== detailRequest.current) return;
      if (!next.run.output && isActiveRun(next.run)) next.run.output = liveText(next.events);
      interfaceSounds.observeRun(next.run.id, next.run.status);
      setDetail(next);
      setRuns(current => current.map(run => (run.id === id ? next.run : run)));
    },
    [api],
  );
  useEffect(() => {
    void Promise.all([refreshProfile(), refreshConversations()]).catch(error => fail(error));
  }, [refreshProfile, refreshConversations]);
  const followedRunId = detail && isActiveRun(detail.run) ? detail.run.id : undefined;
  const latestDetail = useRef(detail);
  latestDetail.current = detail;
  useEffect(() => {
    if (!followedRunId) return;
    const abort = new AbortController();
    const after = latestDetail.current?.events.at(-1)?.seq || 0;
    // The profile (budget, recents) changes only when the run's status does.
    void followRun(
      api,
      followedRunId,
      after,
      abort.signal,
      async ended => {
        await refreshDetail(followedRunId);
        if (ended) await refreshProfile();
      },
      fail,
    );
    return () => abort.abort();
  }, [api, followedRunId, refreshDetail, refreshProfile]);
  async function selectConversation(id: string) {
    // Saved chats are never private: opening one leaves private mode, so its banner cannot describe a kept chat.
    if (id !== conversationId && privateChat.on) setPrivate(false);
    setPendingWork(count => count + 1);
    setError('');
    setOffline(false);
    const request = ++selection.current;
    try {
      const data = await api.get<{ runs: RunDetail['run'][] }>(`/conversations/${id}`);
      // A newer selection or "New chat" won: a late answer must not put this conversation back on screen.
      if (request !== selection.current) return;
      setConversationId(id);
      setChatDraftRevision(revision => revision + 1);
      setRuns(data.runs);
      setDetail(undefined);
      currentRunId.current = '';
      if (data.runs.length) await refreshDetail(data.runs.at(-1)!.id);
    } catch (error) {
      if (request === selection.current) fail(error);
    } finally {
      setPendingWork(count => count - 1);
    }
  }
  async function createRun(mode: Mode, input: string, usecaseId?: string, screeningVersion?: number) {
    interfaceSounds.prime();
    if (mode === 'chat') interfaceSounds.play('send');
    setPendingWork(count => count + 1);
    setError('');
    setOffline(false);
    setNotice('');
    const isPrivate = mode === 'chat' && privateChat.on;
    const continues = runs.every(run => run.mode === mode && Boolean(run.private) === isPrivate);
    const request = selection.current;
    try {
      const run = await api.post<RunDetail['run']>('/runs', {
        conversationId: continues ? conversationId || undefined : undefined,
        mode,
        // Omitted for "Default": the server resolves the workspace default (a private chat: the first private route).
        model: isPrivate ? privateModel(profile?.privateChat, chosenModel(mode)) : chosenModel(mode) || undefined,
        preset: isPrivate ? 'general' : presetFor(mode),
        input,
        usecaseId: mode === 'chat' ? undefined : usecaseId,
        screeningVersion,
        ...(isPrivate && { private: true }),
      });
      // Starting another conversation can win while the server is still accepting this one.
      if (request !== selection.current) {
        if (isPrivate) await api.post(`/private-chats/${run.conversationId}/end`).catch(() => undefined);
        else await refreshConversations().catch(() => undefined);
        return;
      }
      if (mode === 'chat') interfaceSounds.trackRun(run.id);
      setConversationId(run.conversationId);
      setRuns(current =>
        current.every(existing => existing.conversationId === run.conversationId) ? [...current, run] : [run],
      );
      await refreshDetail(run.id);
      await refreshConversations();
      await refreshProfile();
      return run.id;
    } catch (error) {
      if (request !== selection.current) return;
      interfaceSounds.play('attention');
      fail(error);
    } finally {
      setPendingWork(count => count - 1);
    }
  }
  async function action(work: () => Promise<unknown>, success?: string) {
    interfaceSounds.prime();
    setPendingWork(count => count + 1);
    setError('');
    setOffline(false);
    setNotice('');
    try {
      const outcome = await work();
      // A file save reports what it actually saved (or that the panel was cancelled), not the generic success.
      const text = outcome instanceof SavedNotice ? outcome.text : success;
      if (text) setNotice(text);
    } catch (error) {
      interfaceSounds.play('attention');
      fail(error);
    } finally {
      // Refresh after every mutation, including a partly failed one.
      await Promise.all([refreshDetail(currentRunId.current), refreshProfile()]).catch(() => undefined);
      setPendingWork(count => count - 1);
    }
  }
  function reset() {
    void privateChat.end();
    interfaceSounds.reset();
    detailRequest.current++;
    selection.current++;
    currentRunId.current = '';
    setConversationId('');
    setChatDraftRevision(revision => revision + 1);
    setRuns([]);
    setDetail(undefined);
    setError('');
    setOffline(false);
    setNotice('');
  }
  /** Turning the switch either way leaves the current chat (a private one ends) and starts afresh. */
  function setPrivate(next: boolean) {
    reset();
    privateChat.setOn(next);
  }
  /** Leaving Chat exits private mode even when its first turn is still starting. */
  function leavePrivate() {
    if (privateChat.on) setPrivate(false);
  }
  // The explicit choice, if the route is still approved; '' means the workspace default.
  function chosenModel(section: Mode) {
    const choice = choices[section] || '';
    return profile?.models.includes(choice) ? choice : '';
  }
  function setChoice(section: Mode, route: string) {
    const next = { ...choices, [section]: route };
    setChoices(next);
    saveChoices(next);
  }
  function presetFor(mode: Mode) {
    return assistantPreset(mode, profile?.presets ?? [], presets[mode]);
  }
  function setPreset(mode: Mode, preset: string) {
    setPresets(current => ({ ...current, [mode]: preset }));
  }
  async function infer(input: string) {
    if (!detail) return;
    await action(async () => {
      const run = await api.post<RunDetail['run']>(`/runs/${detail.run.id}/infer`, { input });
      interfaceSounds.trackRun(run.id);
      interfaceSounds.play('send');
    }, 'Model assistance requested with the pinned policy and model route.');
  }
  async function resume(runId: string) {
    await action(async () => {
      const run = await api.post<RunDetail['run']>(`/runs/${runId}/resume`);
      interfaceSounds.trackRun(run.id);
      setRuns(current => current.map(item => (item.id === run.id ? run : item)));
      await refreshDetail(run.id);
    }, 'Run resumed from its recorded input and configuration.');
  }
  return {
    infer,
    resume,
    grant,
    setGrant,
    localFiles,
    setLocalFiles,
    profile,
    conversations,
    conversationId,
    chatDraftRevision,
    runs,
    detail,
    error,
    notice,
    busy: pendingWork > 0,
    recents,
    chosenModel,
    setChoice,
    presetFor,
    setPreset,
    setError: (text: string) => {
      setError(text);
      setOffline(false);
    },
    offline,
    setNotice,
    refreshProfile,
    refreshConversations,
    refreshDetail,
    selectConversation,
    createRun,
    action,
    reset,
    privateChat: { on: privateChat.on, visible: privateChat.visible, set: setPrivate, leave: leavePrivate },
  };
}
export type WorkspaceState = ReturnType<typeof useWorkspace>;
