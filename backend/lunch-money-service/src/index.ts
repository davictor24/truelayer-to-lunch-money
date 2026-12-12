import express, { Request, Response } from 'express';
import config from './config';
import logger from './utils/logger';
import lunchMoneyService from './services/lunchMoney';

const app = express();

app.get('/', (_: Request, res: Response) => {
  res.send('OK');
});

app.get('/healthz', (_: Request, res: Response) => {
  res.sendStatus(lunchMoneyService.isHealthy() ? 200 : 503);
});

lunchMoneyService.start().catch((err) => {
  logger.error(`Failed to start: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});

app.listen(config.port, () => {
  logger.info(`Server started at port ${config.port}`);
});
