import { useCallback, useEffect, useRef } from 'react';
import { native } from '../api';
import { useSharedSession } from '../quick/useSharedSession';
import { GeneralPane } from './GeneralPane';
import { Field, Form } from './Form';
import { ServerField } from './ServerField';
import { Settings } from './Settings';
import { useFitWindow } from './useFitWindow';
import './settings.css';

// Root of the native Settings window. The user session comes from the main window through native.
export function SettingsWindow() {
  const session = useSharedSession();
  useEffect(() => {
    document.documentElement.classList.add('settings-window');
  }, []);
  const setTitle = useCallback((title: string) => void native('set_settings_title', { title }).catch(() => {}), []);
  // The main window owns the session, so signing out is a request; then re-read what native holds.
  const signOut = useCallback(() => {
    void native('request_sign_out').catch(() => {});
    setTimeout(session.refresh, 400);
  }, [session.refresh]);

  if (session.status === 'loading') return null;
  if (session.status === 'signedOut') return <SignedOut />;
  return <Settings api={session.api} signOut={signOut} onTitle={setTitle} native serviceUrl={session.baseUrl} />;
}

function SignedOut() {
  const content = useRef<HTMLDivElement>(null);
  useFitWindow(true, content);
  return (
    <div className="settings">
      <section className="settings-pane">
        <div className="settings-content" ref={content}>
          <Form>
            <ServerField native serviceUrl="" />
            <Field label="Account" help="Sign in to Pin to see your account and models.">
              <button className="primary" onClick={() => void native('navigate_main', { target: { section: 'chat' } })}>
                Open Pin
              </button>
            </Field>
          </Form>
          <GeneralPane native />
        </div>
      </section>
    </div>
  );
}
