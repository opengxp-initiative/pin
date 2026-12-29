import { LoginIntro } from '../LoginIntro';
import { ServerForm } from './ServerForm';
import { localServer, type ServerConfig } from './serverConfig';
import './server.css';

// First run in the Mac app, before sign-in. Native saves the server and tells every window; nothing is
// stored here. When the organization manages the server, only an explanation is shown.
export function ConnectServer({ config }: { config: ServerConfig }) {
  const blocked = config.locked;
  return (
    <div className="login-page">
      <LoginIntro />
      <main className="login-form">
        <div className="server-connect">
          <span className="eyebrow">First, choose your server</span>
          <h2>Connect to Pin</h2>
          {blocked ? <Blocked config={config} /> : <Chooser config={config} />}
        </div>
      </main>
    </div>
  );
}

function Chooser({ config }: { config: ServerConfig }) {
  return (
    <>
      <p>Enter the address of your organization’s Pin server. You can change it later in Settings.</p>
      <ServerForm
        initial={config.suggestion ? new URL(config.suggestion).origin : ''}
        submitLabel="Connect"
        onConnected={() => {}}
        shortcut={{ label: 'Use this Mac for local development (localhost:3000)', url: localServer }}
      />
    </>
  );
}

function Blocked({ config }: { config: ServerConfig }) {
  return (
    <p role="alert">
      {config.invalid
        ? 'Your organization’s server setting is not valid. Ask your administrator to check it.'
        : 'Your organization has turned off server changes and has not set a server. Ask your administrator.'}
    </p>
  );
}
