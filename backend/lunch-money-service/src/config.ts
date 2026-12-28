export default {
  logLevel: process.env.LOG_LEVEL ?? 'info',
  port: process.env.PORT ?? 8081,
  lunchMoney: {
    accessToken: process.env.LUNCH_MONEY_ACCESS_TOKEN,
    apiOrigin: process.env.LUNCH_MONEY_API_ORIGIN ?? 'https://dev.lunchmoney.app',
    // Log the pending transactions that would be removed, without removing them
    pendingCleanupDryRun: process.env.PENDING_CLEANUP_DRY_RUN === 'true',
  },
  kafka: {
    brokers: process.env.KAFKA_BROKERS ? process.env.KAFKA_BROKERS.split(',') : ['kafka:9092'],
    topics: {
      transactions: process.env.KAFKA_TRANSACTIONS_TOPIC ?? 'transactions',
    },
  },
};
