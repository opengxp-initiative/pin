import { createServer, type Server } from 'node:http';
import { tlv } from '../apps/server/src/tsa.ts';

/**
 * Local stand-in for an RFC 3161 TSA. Its "token" just wraps the request, which carries the imprint and nonce;
 * it is not a CMS signature. Tests never contact a real TSA.
 */
export class FakeTsa {
  status = 0;
  requests = 0;
  private server?: Server;

  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        this.requests++;
        const status = tlv(0x30, tlv(0x02, Buffer.from([this.status])));
        const token = this.status > 1 ? Buffer.alloc(0) : tlv(0x30, tlv(0x04, Buffer.concat(chunks)));
        res.writeHead(200, { 'content-type': 'application/timestamp-reply' });
        res.end(tlv(0x30, Buffer.concat([status, token])));
      });
    });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/tsa`;
  }

  async stop() {
    await new Promise(resolve => this.server?.close(resolve));
  }
}
