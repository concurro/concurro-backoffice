import { createServer } from 'node:http';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto';

const service = process.env.CONCURRO_SERVICE_REPO;
if (!service) throw new Error('Set CONCURRO_SERVICE_REPO to the Concurro Rust checkout');
const build = resolve('build');
const binary = join(service, 'target/debug/accounts');
const fixture = JSON.parse(await readFile(join(service, 'crates/accounts/tests/credentials_python.json')));
const originalListing = fixture.cases.find((item) => item.name === 'list').vault_response.body;
const originalEntry = fixture.cases.find((item) => item.name === 'add').vault_response.body;

/** An isolated production-build edge with real accounts and fake external dependencies. */
export class BrowserStack {
  constructor() {
    this.role = 'writer';
    this.stage = 'implement';
    this.requests = [];
    this.events = new Set();
    this.vaultCalls = [];
    this.listing = structuredClone(originalListing);
  }

  /** Start ephemeral PostgreSQL, the fake dependencies, real accounts binary and static edge. */
  async start() {
    execFileSync('cargo', ['build', '--locked', '-p', 'concurro-accounts'], { cwd: service, stdio: 'inherit' });
    this.dir = await mkdtemp(join(tmpdir(), 'concurro-browser-'));
    this.container = `concurro-browser-${process.pid}`;
    execFileSync('docker', ['run', '--rm', '-d', '--name', this.container,
      '-e', 'POSTGRES_PASSWORD=browser-fixture', '-p', '127.0.0.1::5432', 'postgres:19.0']);
    const port = execFileSync('docker', ['port', this.container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').at(-1);
    this.pgUrl = `postgres://postgres:browser-fixture@127.0.0.1:${port}/postgres?sslmode=disable`;
    for (let attempt = 0; attempt < 60; attempt++) {
      try { execFileSync('pg_isready', ['-h', '127.0.0.1', '-p', port, '-U', 'postgres'], { stdio: 'ignore' }); break; }
      catch { if (attempt === 59) throw new Error('PostgreSQL did not start'); await new Promise((done) => setTimeout(done, 250)); }
    }
    this.fake = createServer((request, response) => this.external(request, response).catch((error) => this.fail(response, error)));
    await new Promise((done) => this.fake.listen(0, '127.0.0.1', done));
    this.fakeUrl = `http://127.0.0.1:${this.fake.address().port}`;
    this.task = createServer((request, response) => this.external(request, response).catch((error) => this.fail(response, error)));
    await new Promise((done) => this.task.listen(0, '127.0.0.1', done));
    this.taskPort = this.task.address().port;
    this.taskUrl = `http://127.0.0.1:${this.taskPort}`;
    this.edge = createServer((request, response) => this.route(request, response).catch((error) => this.fail(response, error)));
    await new Promise((done) => this.edge.listen(0, '127.0.0.1', done));
    this.url = `http://127.0.0.1:${this.edge.address().port}/concurro`;
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    this.publicKey = publicKey;
    const secrets = { 'database-url': this.pgUrl, 'logout-key': randomBytes(32).toString('hex'),
      'oauth-client-secret': 'secret', 'reader-app.pem': privateKey, 'command-proof.pem': privateKey,
      'viewer-bearer': 'browser-viewer-bearer' };
    for (const [name, value] of Object.entries(secrets)) await writeFile(join(this.dir, name), value);
    this.accountsPort = await this.freePort();
    this.internalPort = await this.freePort();
    const config = `listen = "127.0.0.1:${this.accountsPort}"
internal_listen = "127.0.0.1:${this.internalPort}"
database_url_file = "${join(this.dir, 'database-url')}"
logout_key_file = "${join(this.dir, 'logout-key')}"
public_url = "${this.url}"
oauth_client_id = "client"
oauth_client_secret_file = "${join(this.dir, 'oauth-client-secret')}"
oauth_authorize_url = "${this.fakeUrl}/authorize"
oauth_token_url = "${this.fakeUrl}/token"
github_api_base = "${this.fakeUrl}"
reader_app_id = 42
reader_private_key_file = "${join(this.dir, 'reader-app.pem')}"
command_proof_private_key_file = "${join(this.dir, 'command-proof.pem')}"
viewer_authority_bearer_file = "${join(this.dir, 'viewer-bearer')}"
task_api_url = "${this.taskUrl}"
vault_url = "${this.fakeUrl}"
relay_server = "relay.example:7443"
relay_download_url = "https://example.test/sponsor"
`;
    await writeFile(join(this.dir, 'settings.toml'), config);
    this.accounts = spawn(binary, [], { env: { ...process.env, CONCURRO_ACCOUNTS_CONFIG: join(this.dir, 'settings.toml') } });
    this.accountsLog = '';
    this.accounts.stderr.on('data', (bytes) => { this.accountsLog += bytes; });
    this.accounts.stdout.on('data', (bytes) => { this.accountsLog += bytes; });
    for (let attempt = 0; attempt < 80; attempt++) {
      if (this.accounts.exitCode !== null) throw new Error(`accounts exited: ${this.accountsLog}`);
      try { if ((await fetch(`http://127.0.0.1:${this.accountsPort}/api/health`)).ok) return; }
      catch { /* Wait for migration and listeners. */ }
      await new Promise((done) => setTimeout(done, 250));
    }
    throw new Error(`accounts did not start: ${this.accountsLog}`);
  }

  /** Close every fixture, including the disposable database container. */
  async stop() {
    this.accounts?.kill('SIGTERM');
    for (const client of this.events) client.end();
    await Promise.all([this.fake, this.edge, this.task].filter((server) => server?.listening).map((server) => new Promise((done) => {
      server.closeAllConnections(); server.close(done);
    })));
    if (this.container) execFileSync('docker', ['rm', '-f', this.container], { stdio: 'ignore' });
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }

  /** Clear fake mutations while preserving one actual accounts process. */
  async reset() {
    if (!this.task.listening) await this.restoreTask();
    this.role = 'writer'; this.stage = 'implement'; this.requests = []; this.vaultCalls = [];
    this.listing = structuredClone(originalListing); this.vaultDown = false; this.stale = false;
  }

  /** Refuse the configured task TCP connection, then allow later cases to restore it. */
  async stopTask() {
    await new Promise((done) => { this.task.closeAllConnections(); this.task.close(done); });
  }

  /** Restore the same task endpoint for the next browser case. */
  async restoreTask() {
    await new Promise((done) => this.task.listen(this.taskPort, '127.0.0.1', done));
  }

  /** Emit a real EventSource message after changing the read model. */
  change(stage) {
    this.stage = stage;
    for (const client of this.events) client.write(`event: change\ndata: ${JSON.stringify({ kind: 'tasks', repository: 'acme/issues', issue: 7, targets: [] })}\n\n`);
  }

  async freePort() {
    const server = createServer();
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const port = server.address().port;
    await new Promise((done) => server.close(done));
    return port;
  }

  json(response, status, body) {
    response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body));
  }

  fail(response, error) {
    if (!response.headersSent) this.json(response, 500, { error: String(error) }); else response.end();
  }

  async body(request) {
    const parts = []; for await (const part of request) parts.push(part);
    return Buffer.concat(parts);
  }

  async external(request, response) {
    const url = new URL(request.url, this.fakeUrl);
    const path = url.pathname;
    const auth = request.headers.authorization || '';
    if (path === '/authorize') {
      this.challenge = url.searchParams.get('code_challenge');
      const callback = new URL(url.searchParams.get('redirect_uri'));
      callback.searchParams.set('code', this.role);
      callback.searchParams.set('state', url.searchParams.get('state'));
      response.writeHead(302, { location: callback.href }); response.end(); return;
    }
    if (path === '/token') {
      const fields = new URLSearchParams((await this.body(request)).toString());
      const challenge = createHash('sha256').update(fields.get('code_verifier') || '').digest('base64url');
      if (challenge !== this.challenge) return this.json(response, 400, { error: 'invalid_grant' });
      return this.json(response, 200, { access_token: `user-${fields.get('code')}`, token_type: 'bearer', expires_in: 3600 });
    }
    if (path === '/applications/client/token' && request.method === 'DELETE') return this.json(response, 204, {});
    if (path === '/v1/targets') return this.json(response, 200, { revision: 1, targets: [
      { repository_id: 8, upstream_repository_id: 9, upstream: 'acme/upstream', fork: 'acme/fork',
        issue_repository: 'acme/issues', reviewer_user_id: null,
        launcher: { workflow: 'executor.yml', ref: 'refs/heads/main' } } ] });
    if (path === '/v1/requests') {
      const submission = JSON.parse((await this.body(request)).toString());
      const [header, payload, signature] = submission.proof.split('.');
      if (!verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), this.publicKey, Buffer.from(signature, 'base64url')))
        return this.json(response, 403, { error: 'proof_invalid' });
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const { proof, ...content } = submission;
      if (JSON.stringify(content) !== JSON.stringify(claims.content) || claims.action_id !== request.headers['idempotency-key'])
        return this.json(response, 403, { error: 'proof_mismatch' });
      this.requests.push({ submission, claims });
      return this.json(response, 202, { request_id: `request-${this.requests.length}`, status: 'queued' });
    }
    if (path.startsWith('/credentials')) return this.vault(request, response, path);
    if (path === '/user') return this.json(response, 200, { id: this.role === 'writer' ? 42 : 43,
      login: this.role, name: null, avatar_url: null });
    if (auth.startsWith('Bearer user-')) {
      const role = auth.slice('Bearer user-'.length);
      if (path === '/repos/acme/issues/issues/7' && role !== 'outsider') return this.json(response, 200, { number: 7 });
      if (['/repos/acme/upstream', '/repos/acme/fork', '/repos/acme/issues'].includes(path) && role === 'writer')
        return this.json(response, 200, { id: 8, full_name: path.slice(7) });
      return this.json(response, 404, { message: 'Not found' });
    }
    if (path === '/repos/acme/upstream/installation') return this.json(response, 200,
      { id: 7, repository_selection: 'selected', account: { login: 'acme' } });
    if (path === '/app/installations/7/access_tokens') return this.json(response, 200,
      { token: 'installation-read', permissions: { contents: 'read' }, expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (path === '/installation/repositories') return this.json(response, 200,
      { total_count: 1, repositories: [{ full_name: 'acme/upstream' }] });
    if (path === '/repos/acme/upstream/collaborators/writer/permission') return this.json(response, 200, { permission: 'write' });
    return this.json(response, 404, { error: path });
  }

  async vault(request, response, path) {
    const body = request.method === 'GET' || request.method === 'DELETE' ? {} : JSON.parse((await this.body(request)).toString());
    this.vaultCalls.push({ method: request.method, path, body, auth: request.headers.authorization });
    if (this.vaultDown && request.method !== 'GET') return this.json(response, 503, { error: 'vault unavailable' });
    if (path === '/credentials' && request.method === 'GET') return this.json(response, 200, this.listing);
    if (path === '/credentials/relay/status') return this.json(response, 200, { service: 'online', relays: [] });
    if (path === '/credentials' && request.method === 'POST') {
      const entry = structuredClone(originalEntry);
      Object.assign(entry, { entry_id: randomBytes(16).toString('hex'), name: body.name, enabled: true,
        roles: body.roles, profiles: body.profiles, provider: body.route.split('-')[0], route: body.route, revision: 1 });
      const group = this.listing.providers.find((item) => item.provider === entry.provider);
      group.entries.push(entry); group.revision++;
      return this.json(response, 200, entry);
    }
    if (path.startsWith('/credentials/order/')) {
      const group = this.listing.providers.find((item) => item.provider === path.split('/').at(-1));
      if (this.stale || body.revision !== group.revision) return this.json(response, 409, { error: 'stale revision' });
      group.entries.sort((a, b) => body.entries.indexOf(a.entry_id) - body.entries.indexOf(b.entry_id));
      group.revision++;
      return this.json(response, 200, group);
    }
    const id = path.split('/')[2];
    const group = this.listing.providers.find((item) => item.entries.some((entry) => entry.entry_id === id));
    const entry = group?.entries.find((item) => item.entry_id === id);
    if (!entry) return this.json(response, 404, { error: 'not found' });
    if (this.stale || (request.method !== 'DELETE' && body.revision !== entry.revision)) return this.json(response, 409, { error: 'stale revision' });
    if (request.method === 'DELETE') { group.entries = group.entries.filter((item) => item !== entry); group.revision++;
      return this.json(response, 200, { ...entry, removed: new Date().toISOString() }); }
    if (path.endsWith('/secret')) entry.record.version++;
    else Object.assign(entry, { name: body.name ?? entry.name, enabled: body.enabled ?? entry.enabled });
    entry.revision++; group.revision++;
    return this.json(response, 200, entry);
  }

  async route(request, response) {
    const path = new URL(request.url, this.url).pathname;
    if (!path.startsWith('/concurro')) return this.json(response, 404, { error: 'outside app' });
    const subpath = path.slice('/concurro'.length) || '/';
    if (subpath === '/api/v2/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.write(': connected\n\n'); this.events.add(response);
      request.on('close', () => this.events.delete(response)); return;
    }
    if (subpath.startsWith('/api/v2/')) return this.readApi(response, subpath.slice('/api/v2'.length));
    if (subpath.startsWith('/api/') || subpath.startsWith('/auth/')) {
      const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await this.body(request);
      const upstream = await fetch(`http://127.0.0.1:${this.accountsPort}${subpath}${new URL(request.url, this.url).search}`, {
        method: request.method, headers: { ...request.headers, host: `127.0.0.1:${this.accountsPort}` }, body, redirect: 'manual' });
      const headers = Object.fromEntries(upstream.headers);
      if (upstream.headers.getSetCookie().length) headers['set-cookie'] = upstream.headers.getSetCookie();
      response.writeHead(upstream.status, headers); response.end(Buffer.from(await upstream.arrayBuffer())); return;
    }
    const file = resolve(build, `.${subpath}`);
    const safe = file.startsWith(build + '/') ? file : join(build, 'index.html');
    let data; let fallback = false;
    try { data = await readFile(safe); } catch { data = await readFile(join(build, 'index.html')); fallback = true; }
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
      '.json': 'application/json', '.woff2': 'font/woff2' }[fallback ? '.html' : extname(safe)] || 'application/octet-stream';
    response.writeHead(200, { 'content-type': mime }); response.end(data);
  }

  readApi(response, path) {
    const task = { id: 'task-7', kind: 'contribution', repository_id: 8, repository: 'acme/issues',
      issue_number: 7, stage: this.stage, title: 'Browser fixture task', author: 'author',
      updated_at: new Date().toISOString(), plan_id: null, consent: [], reason: null,
      mode: 'manual', pull_request: null, revision: this.stage === 'implement' ? 1 : 2 };
    const target = { upstream: 'acme/upstream', fork: 'acme/fork', issue_repository: 'acme/issues' };
    if (path === '/targets') return this.json(response, 200, { targets: [target] });
    if (path === '/tasks' || path.startsWith('/tasks?')) return this.json(response, 200, { tasks: [task], next_cursor: null, revision: task.revision });
    if (path === '/activity') return this.json(response, 200, { events: [] });
    if (path === '/issues/acme/issues/7') return this.json(response, 200,
      { task, issue: { document: { number: 7, title: 'Browser fixture task', state: 'open', user: { login: 'author' } } },
        consent: [], historical_turns: [], viewer: { tier: this.role === 'writer' ? 'writer' : 'reader' } });
    if (path === '/tasks/task-7') return this.json(response, 200,
      { task, records: [], history: {}, viewer: { id: 42, login: this.role, tier: this.role === 'writer' ? 'writer' : 'reader' }, revision: task.revision });
    if (path.startsWith('/targets/') && path.endsWith('/index')) return this.json(response, 200, { rows: [], next_cursor: null });
    if (path.startsWith('/targets/') && path.endsWith('/historical')) return this.json(response, 200, { rows: [], next_cursor: null });
    if (path.startsWith('/targets/') && path.includes('/historical?')) return this.json(response, 200, { rows: [], next_cursor: null });
    return this.json(response, 404, { error: `fixture missing: ${path}` });
  }
}
