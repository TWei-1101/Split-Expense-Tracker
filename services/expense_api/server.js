import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { applicationDefault, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { loadConfig, createAuthenticator, readPrivateFile } from './config.js';
import { createMcpHandler } from './mcp.js';
import { createFirestoreStore } from './firestore-store.js';
import { createExpenseService } from './expense-service.js';

try {
  const config = loadConfig(process.env.EXPENSE_API_CONFIG);
  const authenticate = createAuthenticator(config.agents);
  const app = initializeApp({ credential: applicationDefault(), projectId: config.projectId });
  const api = createExpenseService(createFirestoreStore({ db: getFirestore(app), auth: getAuth(app), appId: config.appId }));
  const handler = createMcpHandler({
    api, authenticate, allowedHosts: config.allowedHosts, allowedOrigins: config.allowedOrigins,
  });
  const options = { requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 };
  const server = config.tls ? createTlsServer({
    ...options, cert: readFileSync(config.tls.certFile), key: readPrivateFile(config.tls.keyFile),
  }, handler) : createServer(options, handler);
  server.on('error', () => {
    console.error('expense_api: listen or TLS setup failed');
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => console.info('expense_api: listening'));
} catch {
  console.error('expense_api: startup failed; check configuration, file permissions, credentials and TLS');
  process.exitCode = 1;
}
