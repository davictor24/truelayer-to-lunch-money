// Fake settings for unit tests. Imported before anything that reads config, since config and
// encryption read the environment when they are first loaded.
Object.assign(process.env, {
  TRUELAYER_AUTH_ORIGIN: 'https://auth.example.test',
  TRUELAYER_API_ORIGIN: 'https://api.example.test',
  TRUELAYER_CLIENT_ID: 'fake-client-id',
  TRUELAYER_CLIENT_SECRET: 'fake-client-secret',
  TRUELAYER_REDIRECT_URI: 'https://app.example.test/truelayer/redirect',
  TRUELAYER_PROVIDERS: 'uk-cs-mock',
  TRUELAYER_STATE_SECRET: 'fake-state-secret',
  TRUELAYER_TOKEN_ENCRYPTION_SECRET: 'fake-encryption-secret',
  TRUELAYER_TOKEN_ENCRYPTION_SALT: 'fake-encryption-salt',
  KAFKA_BROKERS: 'kafka.example.test:9092',
  KAFKA_TRANSACTIONS_TOPIC: 'test-transactions',
});
