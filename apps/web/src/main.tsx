import React from 'react';
import ReactDOM from 'react-dom/client';
import { nativeAvailable } from './api';
import { relayPopupResult } from './oidc';
import './tokens.css';
import './styles.css';
import './layout.css';
import './views.css';
import './responsive.css';
import './shell.css';
import './toolbar.css';
import './sidebar.css';
import './sso.css';
import { desktopPlatform } from './platform';

// Each tab or native window keeps its entry point for its entire lifetime.
async function windowComponent(view: string | null) {
  switch (view) {
    case 'quick':
      return (await import('./quick/QuickPanel')).QuickPanel;
    case 'settings':
      return (await import('./settings/SettingsWindow')).SettingsWindow;
    case 'admin':
      return (await import('./console/ConsoleWindow')).WebConsole;
    default:
      if (nativeAvailable) {
        document.documentElement.classList.add('native');
        if (desktopPlatform(navigator.userAgent) === 'mac') document.documentElement.classList.add('mac');
      }
      return (await import('./App')).App;
  }
}

async function startWindow() {
  const root = ReactDOM.createRoot(document.getElementById('root')!);
  const loading = window.setTimeout(
    () =>
      root.render(
        <div className="window-start" role="status">
          Opening Pin…
        </div>,
      ),
    350,
  );
  try {
    const Root = await windowComponent(new URLSearchParams(location.search).get('view'));
    root.render(
      <React.StrictMode>
        <Root />
      </React.StrictMode>,
    );
  } catch {
    // An update can replace a chunk after this window fetched its entry script.
    root.render(
      <div className="window-start" role="alert">
        This window couldn’t load.
        <button className="primary" onClick={() => location.reload()}>
          Reload Pin
        </button>
      </div>,
    );
  } finally {
    window.clearTimeout(loading);
  }
}

// A step-up popup only relays its result to the opener.
if (!relayPopupResult()) void startWindow();
