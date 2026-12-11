// Central configuration. Everything comes from environment variables (see .env.example);
// nothing secret is ever hard-coded.
const env = process.env;

function str(name: string, def?: string): string {
  const v = env[name];
  if (v === undefined || v === '') {
    if (def === undefined) throw new Error(`Missing required environment variable ${name}`);
    return def;
  }
  return v;
}
function num(name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${name} must be a number`);
  return n;
}
function bool(name: string, def: boolean): boolean {
  const v = env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}
const opt = (name: string) => (env[name] ? env[name] : undefined);

const nodeEnv = str('NODE_ENV', 'development');
const isProd = nodeEnv === 'production';
const isTest = nodeEnv === 'test';
// Serverless hosts (Vercel) run short-lived functions: no MQTT broker, no timers, no long-lived streams.
const serverless = bool('SERVERLESS', Boolean(env.VERCEL));

export const config = {
  nodeEnv,
  isProd,
  isTest,
  serverless,
  /** Server-Sent Events need a long-lived process; without them the web app refreshes periodically. */
  liveStream: bool('LIVE_STREAM', !serverless),
  /** Shared secret for the scheduled-job endpoint (Vercel Cron sends it as a Bearer token). */
  cronSecret: opt('CRON_SECRET'),
  /** Set to false behind connection poolers that reject session parameters (PgBouncer). */
  dbSessionTimeouts: bool('DB_SESSION_TIMEOUTS', true),
  appName: str('APP_NAME', 'Verdia'),
  host: str('HOST', '0.0.0.0'),
  port: num('PORT', 4100),
  /** Public URL of the web app, used in e-mail links and push notifications. */
  appUrl: str('APP_URL', 'http://localhost:5183').replace(/\/$/, ''),
  databaseUrl: str('DATABASE_URL'),
  dbPoolMax: num('DB_POOL_MAX', serverless ? 3 : 10),
  logLevel: str('LOG_LEVEL', isTest ? 'silent' : 'info'),
  trustProxy: bool('TRUST_PROXY', isProd),
  cookieSecure: bool('COOKIE_SECURE', isProd),
  sessionTtlHours: num('SESSION_TTL_HOURS', 24 * 7),
  allowSignup: bool('ALLOW_SIGNUP', !isProd),
  /** scrypt cost. 2^15 in production; tests lower it to stay fast. */
  scryptN: num('SCRYPT_N', isTest ? 1024 : 32768),
  webDist: opt('WEB_DIST'),
  worker: {
    enabled: bool('WORKER_ENABLED', !isTest && !serverless),
    intervalMs: num('WORKER_INTERVAL_MS', 15000),
    dispatchIntervalMs: num('DISPATCH_INTERVAL_MS', 5000),
  },
  mqtt: {
    enabled: bool('MQTT_ENABLED', !isTest && !serverless),
    port: num('MQTT_PORT', 18830),
    /** Plain TCP listener. Disable in production and expose only the TLS listener. */
    tcpEnabled: bool('MQTT_TCP_ENABLED', !isProd),
    tlsPort: num('MQTT_TLS_PORT', 8883),
    tlsCertFile: opt('MQTT_TLS_CERT_FILE'),
    tlsKeyFile: opt('MQTT_TLS_KEY_FILE'),
  },
  smtp: {
    host: opt('SMTP_HOST'),
    port: num('SMTP_PORT', 587),
    secure: bool('SMTP_SECURE', false),
    user: opt('SMTP_USER'),
    pass: opt('SMTP_PASS'),
    from: str('SMTP_FROM', 'Verdia Alerts <alerts@localhost>'),
  },
  twilio: {
    accountSid: opt('TWILIO_ACCOUNT_SID'),
    authToken: opt('TWILIO_AUTH_TOKEN'),
    from: opt('TWILIO_FROM'),
  },
  telegram: { botToken: opt('TELEGRAM_BOT_TOKEN') },
  vapid: {
    publicKey: opt('VAPID_PUBLIC_KEY'),
    privateKey: opt('VAPID_PRIVATE_KEY'),
    subject: str('VAPID_SUBJECT', 'mailto:admin@localhost'),
  },
};
export type Config = typeof config;
