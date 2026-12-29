import { useEffect, useRef, useState } from 'react';
import { message, type PinApi, type Profile } from '../api';
import { AboutPane } from './AboutPane';
import { AccountPane } from './AccountPane';
import { GeneralPane } from './GeneralPane';
import { ModelsPane } from './ModelsPane';
import { PrivacyPane } from './PrivacyPane';
import { NotificationsPane } from './NotificationsPane';
import { PaneIcon } from './PaneIcon';
import { panes, type PaneId } from './preferences';
import { useFitWindow } from './useFitWindow';
import './settings.css';

interface Props {
  api: PinApi;
  // Ends the user session; where that happens differs (this window, or the main window via native).
  signOut: () => void;
  // Native window title follows the selected pane; the native window also sizes itself to the pane.
  onTitle?: (title: string) => void;
  native: boolean;
  serviceUrl: string;
}

// One set of panes, mounted by the Mac Settings window and by the web app's Settings sheet.
export function Settings({ api, signOut, onTitle, native, serviceUrl }: Props) {
  const [pane, setPane] = useState<PaneId>('general');
  const [profile, setProfile] = useState<Profile>();
  const [error, setError] = useState('');
  const tabs = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useFitWindow(!!onTitle, content, tabs);
  useEffect(() => {
    api.get<Profile>('/me').then(setProfile, reason => setError(message(reason)));
  }, [api]);
  const title = panes.find(item => item.id === pane)!.label;
  useEffect(() => onTitle?.(title), [title]);

  return (
    <div className="settings">
      <div className="settings-tabs" role="tablist" aria-label="Settings" ref={tabs}>
        {panes.map(item => (
          <button
            key={item.id}
            role="tab"
            id={`tab-${item.id}`}
            aria-selected={pane === item.id}
            aria-controls="settings-pane"
            onClick={() => setPane(item.id)}
          >
            <PaneIcon name={item.id} />
            {item.label}
          </button>
        ))}
      </div>
      <section className="settings-pane" id="settings-pane" role="tabpanel" aria-labelledby={`tab-${pane}`}>
        <div className="settings-content" ref={content}>
          {!onTitle && <h2>{title}</h2>}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {pane === 'general' && <GeneralPane native={native} />}
          {pane === 'account' && (
            <AccountPane api={api} profile={profile} native={native} serviceUrl={serviceUrl} signOut={signOut} />
          )}
          {pane === 'notifications' && <NotificationsPane api={api} />}
          {pane === 'models' && <ModelsPane profile={profile} />}
          {pane === 'privacy' && <PrivacyPane api={api} />}
          {pane === 'about' && <AboutPane native={native} serviceUrl={serviceUrl} />}
        </div>
      </section>
    </div>
  );
}
