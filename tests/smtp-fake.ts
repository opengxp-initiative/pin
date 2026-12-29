import { createServer, type Server, type Socket } from 'node:net';

export interface Received {
  from: string;
  to: string[];
  data: string;
  auth: { user: string; pass: string };
}

/** A tiny local SMTP listener for tests. It never relays: it records what it is given. */
export class FakeSmtp {
  messages: Received[] = [];
  /** Number of upcoming RCPT commands to answer with a temporary failure. */
  failNext = 0;
  port = 0;
  private server: Server;

  constructor() {
    this.server = createServer(socket => this.serve(socket));
  }

  async start() {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }

  async stop() {
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  private serve(socket: Socket) {
    let buffer = '';
    let mode = 'command';
    const current: Received = { from: '', to: [], data: '', auth: { user: '', pass: '' } };
    const send = (line: string) => socket.write(line + '\r\n');
    send('220 fake ESMTP');
    socket.on('data', chunk => {
      buffer += chunk.toString();
      if (mode === 'data') {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end < 0) return;
        current.data = buffer.slice(0, end);
        buffer = buffer.slice(end + 5);
        this.messages.push({ ...current, to: [...current.to] });
        current.to = [];
        mode = 'command';
        send('250 queued');
      }
      for (let i = buffer.indexOf('\r\n'); i >= 0; i = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        mode = this.line(line, mode, current, send);
        if (mode === 'data') break;
      }
    });
    socket.on('error', () => undefined);
  }

  private line(line: string, mode: string, current: Received, send: (line: string) => void) {
    const upper = line.toUpperCase();
    if (mode === 'plain') {
      const [, user, pass] = Buffer.from(line, 'base64').toString().split('\0');
      Object.assign(current.auth, { user, pass });
      send('235 ok');
      return 'command';
    }
    if (mode === 'login-user') {
      current.auth.user = Buffer.from(line, 'base64').toString();
      send('334 UGFzc3dvcmQ6');
      return 'login-pass';
    }
    if (mode === 'login-pass') {
      current.auth.pass = Buffer.from(line, 'base64').toString();
      send('235 ok');
      return 'command';
    }
    if (upper.startsWith('EHLO')) send('250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME');
    else if (upper.startsWith('AUTH PLAIN ')) {
      const [, user, pass] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
      Object.assign(current.auth, { user, pass });
      send('235 ok');
    } else if (upper === 'AUTH PLAIN') {
      send('334 ');
      return 'plain';
    } else if (upper.startsWith('AUTH LOGIN')) {
      send('334 VXNlcm5hbWU6');
      return 'login-user';
    } else if (upper.startsWith('MAIL FROM')) {
      current.from = line.slice(10);
      send('250 ok');
    } else if (upper.startsWith('RCPT TO')) {
      if (this.failNext > 0) {
        this.failNext--;
        send('451 try again later');
      } else {
        current.to.push(line.slice(8));
        send('250 ok');
      }
    } else if (upper === 'DATA') {
      send('354 go ahead');
      return 'data';
    } else if (upper === 'QUIT') send('221 bye');
    else send('250 ok');
    return mode;
  }
}
