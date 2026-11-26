// Must be first: it patches Express's router prototype so an async handler
// that throws returns 500 instead of terminating the process, and ES modules
// evaluate imports before the importing module's body.
import './asyncGuard.js';
import express from 'express';
import { config, jwtSecretProblem } from './config.js';
import { connectDb } from './db.js';
import { healthz } from './healthz.js';
import { reconcileTtl } from './services/ttlReconcile.js';
import { AuditLog } from './models/AuditLog.js';
import { StatSample } from './models/StatSample.js';
import { DeliveryCheck } from './models/DeliveryCheck.js';
import { AgentTask } from './models/AgentTask.js';
import { setupRouter } from './routes/setup.js';
import { authRouter } from './routes/auth.js';
import { usersRouter } from './routes/users.js';
import { rolesRouter } from './routes/roles.js';
import { serversRouter } from './routes/servers.js';
import { llhlsRouter } from './routes/llhls.js';
import { nimbleRouter } from './routes/nimbleProxy.js';
import { zabbixRouter } from './routes/zabbix.js';
import { settingsRouter } from './routes/settings.js';
import { playlistsRouter } from './routes/playlists.js';
import { streamTagsRouter } from './routes/streamTags.js';
import { copyStreamsRouter } from './routes/copyStreams.js';
import { categoriesRouter } from './routes/categories.js';
import { statsRouter } from './routes/stats.js';
import { logsRouter } from './routes/logs.js';
import { logDashboardRouter } from './routes/logDashboards.js';
import { agentEnrollRouter } from './routes/agentEnroll.js';
import { agentGatewayRouter } from './routes/agentGateway.js';
import { agentFleetRouter } from './routes/agentFleet.js';
import { agentRouter } from './routes/agentProxy.js';
import { transcoderGraphRouter } from './routes/transcoderGraph.js';
import { transcoderTemplateRouter } from './routes/transcoderTemplate.js';
import { transcoderFleetRouter } from './routes/transcoderFleet.js';
import { transcoderEditRouter } from './routes/transcoderEdit.js';
import { startStatsCollector } from './services/statsCollector.js';
import { startMonitor } from './services/deliveryMonitor.js';
import { probeChannel } from './services/channelProbe.js';
import { startSpoolSweeper } from './services/mediaSpool.js';
import { startTaskReaper } from './services/agentBus.js';
import { startAgentWatchdog } from './services/agentWatchdog.js';
import { wmspanelRouter } from './routes/wmspanelProxy.js';
import { functionsRouter } from './routes/functions.js';
import { geoipRouter } from './routes/geoip.js';
import { cdnNetworkRouter } from './routes/cdnNetworks.js';
import { deliveryRoutesRouter } from './routes/deliveryRoutes.js';
import { probeRouter } from './routes/probes.js';
import { arbiterRouter } from './routes/arbiter.js';
import { channelRouter } from './routes/channels.js';
import { auditRouter } from './routes/audit.js';
import { apiTokensRouter } from './routes/apiTokens.js';
import { webhooksRouter } from './routes/webhooks.js';
import { Event, WebhookSubscription, WebhookDelivery } from './models/Webhook.js';
import { Settings } from './models/Settings.js';
import { configureEvents, ensureInstance } from './services/events.js';
import { startWebhookDispatcher } from './services/webhooks.js';
import { startEventWatch } from './services/eventWatch.js';
import { v1Router } from './api/v1.js';
import { auditMutations } from './services/audit.js';
import { startPeriodicSync } from './services/wmspanelSync.js';

const app = express();
app.disable('x-powered-by');
// The panel always runs behind nginx (see docker-compose.yml), which terminates
// TLS. Without this, req.protocol is 'http' no matter how the browser reached
// us — which is how the agent installer came to hand out an http:// URL for a
// panel that is served over https, and why the "this panel is on plain HTTP"
// warning fired on a panel that was not. TRUST_PROXY counts hops; set it to 2
// if there is a CDN in front of nginx as well, or 0 to disable when the panel
// is exposed directly.
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));
// Media uploads are streamed straight through to the server agent, so the JSON
// parser must not consume (or reject) their binary body.
const isMediaUpload = (req) => req.method === 'PUT' && /^\/api\/servers\/[^/]+\/agent\/media$/.test(req.path);
app.use((req, res, next) => (isMediaUpload(req) ? next() : express.json({ limit: '1mb' })(req, res, next)));

app.get('/api/health', (_req, res) => res.json({ ok: true }));
// upd/0 P6 — what the update engine checks on loopback after an install (src/healthz.js).
app.get('/healthz', healthz());
app.use('/api/setup', setupRouter);
app.use('/api', auditMutations);
// The external API (nnm-api/1, docs/api/) — here, right after auditMutations (so its mutations are
// logged) and BEFORE anything mounted on the whole of /api. Further down, routers mounted on '/api'
// (geoip) run requireAuth on every request that reaches them: mounted at the end, every /api/v1 call met
// a JWT check first — the open /api/v1/openapi.json answered 401 and no `nnm_` token worked at all.
// Found by the eterix-lab run of 1.32.0; tests/api-v1.test.mjs now holds the order.
app.use('/api/v1', v1Router);
app.use('/api/auth', authRouter);
app.use('/api/users', usersRouter);
app.use('/api/roles', rolesRouter);
app.use('/api/servers', serversRouter);
app.use('/api/llhls', llhlsRouter);
app.use('/api/nimble', nimbleRouter);
app.use('/api/zabbix', zabbixRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/wmspanel', wmspanelRouter);
app.use('/api/functions', functionsRouter);
app.use('/api/playlists', playlistsRouter);
app.use('/api/stream-tags', streamTagsRouter);
app.use('/api/wmspanel', copyStreamsRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/stats', statsRouter);
// Declared first: its public share routes must not be shadowed by the
// authenticated log router mounted on the same prefix.
app.use('/api/log-dashboards', logDashboardRouter);
app.use('/api/logs', logsRouter);
// iter12 m1 — the agent's own entry point. Authenticated by the agent token,
// never by an operator session.
app.use('/api/agent-gw', agentGatewayRouter);
app.use('/api/agent-fleet', agentFleetRouter);
app.use('/api', agentEnrollRouter);
app.use('/api/servers', agentRouter);
app.use('/api/wmspanel', transcoderGraphRouter);
app.use('/api/wmspanel', transcoderTemplateRouter);
app.use('/api/wmspanel', transcoderFleetRouter);
app.use('/api/wmspanel', transcoderEditRouter);
app.use('/api', geoipRouter);
app.use('/api/cdn', cdnNetworkRouter);
app.use('/api/cdn', deliveryRoutesRouter);
app.use('/api/cdn', probeRouter);
app.use('/api/cdn', arbiterRouter);
app.use('/api/cdn', channelRouter);
app.use('/api/audit', auditRouter);
app.use('/api/api-tokens', apiTokensRouter);
app.use('/api/webhooks', webhooksRouter);

app.use((err, _req, res, _next) => {
  console.error('[unhandled]', err);
  res.status(500).json({ error: 'Internal server error' });
});

const start = async () => {
  // NN-7: never run on a missing or guessable signing secret.
  const secretProblem = jwtSecretProblem();
  if (secretProblem) {
    console.error(`[fatal] ${secretProblem} — set it in /etc/nnm-control/nnm-control.env (sudo dpkg-reconfigure nnm-control generates one)`);
    process.exit(1);
  }
  await connectDb();
  // Retention in the schema is not retention in the database until something
  // makes it so: `expireAfterSeconds` is fixed when the index is created, and
  // changing the schema afterwards changes nothing on a machine that already
  // has it. Reconciled here, once, before anything starts writing.
  await reconcileTtl([AuditLog, StatSample, DeliveryCheck, AgentTask, Event, WebhookDelivery])
    .catch(e => console.error('[ttl]', e?.message || e));
  // evt/1: the installation's identity first, then events can be written and delivered.
  await ensureInstance(Settings).catch(e => console.error('[events] instance id:', e?.message || e));
  configureEvents({ Settings, Event, WebhookSubscription, WebhookDelivery });
  startWebhookDispatcher({ Event, WebhookSubscription, WebhookDelivery });
  await startEventWatch().catch(e => console.error('[watch]', e?.message || e));
  startPeriodicSync();
  await startStatsCollector();
  // Delivery monitoring. Per-network and off by default, so installing the
  // panel does not start it making requests to production; the loop runs
  // regardless and finds nothing to do until somebody switches a network on.
  startMonitor({ probe: probeChannel, onError: (e) => console.error('[monitor]', e?.message || e) });
  startSpoolSweeper();
  startTaskReaper();
  startAgentWatchdog();
  if (!config.setupToken) {
    console.warn('[setup] SETUP_TOKEN is empty — first-run setup via web UI is disabled until it is set.');
  }
  app.listen(config.port, () => console.log(`[api] listening on :${config.port}`));
};
start().catch(e => { console.error('[fatal]', e); process.exit(1); });
