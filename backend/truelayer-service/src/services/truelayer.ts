import { Kafka, Producer } from 'kafkajs';
import jwt from 'jsonwebtoken';
import config from '../config';
import logger from '../utils/logger';
import ConnectionModel from '../models/connection';
import { Connection, Token } from '../schemas/connection';
import { Metadata, Provider } from '../schemas/metadata';
import { Account } from '../schemas/account';
import { Card } from '../schemas/card';
import { encrypt, decrypt } from '../utils/encryption';
import { keepLunchMoneyNames, lunchMoneyName } from './accountNames';

const MAX_RETRIES = 8;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 60000;

const snippet = (body: string): string => body.replace(/\s+/g, ' ').trim().slice(0, 200);

export interface DecodedState {
  name: string,
  url: string
}

interface Tokens {
  access_token: Token;
  refresh_token: Token;
}

interface Transactions {
  source: TransactionSource;
  transactions: Transaction[];
  // Set on full syncs: the pending transactions sent are all of them since this time,
  // so the other side can remove pending ones that have since gone
  all_pending_since?: string;
}

interface TransactionSource {
  account_id: string;
  name: string;
  // Finds its Lunch Money account. Missing for accounts saved before it existed,
  // until the next refresh of the account list.
  lunch_money_id?: string;
  connection_name: string;
  type: 'account' | 'card';
  sub_type: string;
  provider: string;
  balance?: number;
  currency: string;
}

interface Transaction {
  timestamp: string;
  description: string;
  amount: number;
  currency: string;
  status: 'cleared' | 'pending';
  transaction_type: string;
  transaction_category: string;
  transaction_classification: string[];
  normalised_provider_transaction_id?: string;
  merchant_name?: string;
}

function dateDaysAgo(date: Date, daysAgo: number): Date {
  return new Date(date.getTime() - daysAgo * 24 * 3600 * 1000);
}

export class TruelayerService {
  private static readonly WAY_BACK_DAYS = 30;

  private producer: Producer;

  constructor() {
    const kafka = new Kafka({
      clientId: 'truelayer-service',
      brokers: config.kafka.brokers,
    });
    this.producer = kafka.producer();
  }

  getAuthURL(name: string, url: string): string {
    if (!config.truelayer.state.secret) {
      throw new Error('TRUELAYER_STATE_SECRET environment variable not specified');
    }
    if (!config.truelayer.clientID) {
      throw new Error('TRUELAYER_CLIENT_ID environment variable not specified');
    }
    if (!config.truelayer.redirectURI) {
      throw new Error('TRUELAYER_REDIRECT_URI environment variable not specified');
    }

    const state = jwt.sign(
      { name, url },
      config.truelayer.state.secret,
      { expiresIn: 300 },
    );
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: config.truelayer.clientID,
      // TODO: Get data on direct debits and standing orders too, since we have permission
      scope: 'info accounts balance cards transactions direct_debits standing_orders offline_access',
      redirect_uri: config.truelayer.redirectURI,
      providers: config.truelayer.providers,
      state,
    });
    const authURL = `${config.truelayer.authOrigin}?${query.toString()}`;
    logger.verbose(`Auth URL for connection ${name} from URL ${url} - ${authURL.replace(state, 'REDACTED')}`);
    return authURL;
  }

  async getConnections(): Promise<Connection[]> {
    const connections = await ConnectionModel.find({}).exec();
    const count = connections.length;
    logger.info(`Retrieved ${count} connection${count === 1 ? '' : 's'} from DB`);
    return connections;
  }

  decodeState(state: string): DecodedState {
    if (!config.truelayer.state.secret) {
      throw new Error('TRUELAYER_STATE_SECRET environment variable not specified');
    }

    const decodedState = jwt.verify(
      state,
      config.truelayer.state.secret,
    ) as DecodedState;
    const { name, url } = decodedState;
    if (typeof name !== 'string' || typeof url !== 'string') {
      throw new Error('Invalid state');
    }
    logger.info(`Decoded state for connection ${name} from URL ${url}`);
    return decodedState;
  }

  async createConnection(name: string, code: string): Promise<Connection> {
    logger.info(`Creating connection for ${name}`);
    // 1. Get tokens
    const tokens = await this.getTokens(code);

    // 2. Get connection metadata
    const metadata = await this.getConnectionMetadata(tokens.access_token.token);

    // 3. Get user full name
    const fullName = await this.getUserFullName(tokens.access_token.token);

    // 4. Get accounts and cards. If this is a reconnection, each keeps the name it was synced
    // under before, even if the bank now calls it something else
    const previous = await ConnectionModel.findOne({ connection_name: name }).exec();
    const fetchedAccounts = await this.getTransactionSources(
      'account',
      tokens.access_token.token,
    ) as Account[];
    const accounts = this.keepNames(name, previous?.accounts ?? [], fetchedAccounts);

    // 5. Get cards
    const fetchedCards = await this.getTransactionSources(
      'card',
      tokens.access_token.token,
    ) as Card[];
    const cards = this.keepNames(name, previous?.cards ?? [], fetchedCards);

    // 6. Save all the information into the database
    const connection = await this.saveConnection(
      name,
      fullName,
      tokens.access_token,
      tokens.refresh_token,
      metadata,
      accounts,
      cards,
    );

    // 7. Sync transactions which happened within the past WAY_BACK_DAYS days
    this.queueTransactionsForConnectionWayBack(connection).catch((err) => {
      logger.error(`An error occurred when queueing transactions for new connection ${name}`);
      logger.error(err.stack);
    });

    return connection;
  }

  async deleteConnection(name: string): Promise<void> {
    const result = await ConnectionModel.deleteOne({ connection_name: name }).exec();
    const count = result.deletedCount;
    logger.info(`Deleted ${count} connection${count === 1 ? '' : 's'} from DB`);
  }

  async queueTransactions(
    since?: Date,
    includeCurrentBalance?: boolean,
  ): Promise<void> {
    const connections = await this.getConnections();
    const count = connections.length;
    logger.info(`Queueing transactions for ${count} connection${count === 1 ? '' : 's'}`);
    await Promise.all(
      connections.map((connection) => this.queueTransactionsForConnection(
        connection,
        since,
        includeCurrentBalance,
      )),
    );
  }

  async queueTransactionsWayBack(): Promise<void> {
    const connections = await this.getConnections();
    const since = dateDaysAgo(new Date(), TruelayerService.WAY_BACK_DAYS);
    // Each connection refreshes its accounts and cards on its own. One that cannot (say its
    // consent has expired) still syncs with the list it has, and the others carry on.
    await Promise.all(
      connections.map(async (connection) => {
        const name = connection.connection_name;
        try {
          await this.updateTransactionSources(connection);
        } catch (err) {
          logger.error(
            `Could not refresh the accounts and cards for ${name}, syncing the saved ones`,
          );
          logger.error(err instanceof Error ? err.stack : String(err));
        }
        // Read it back for the lists and any access token the refresh saved
        const latest = await ConnectionModel.findOne({ connection_name: name }).exec();
        if (latest) {
          await this.queueTransactionsForConnection(latest, since, true);
        }
      }),
    );
  }

  // Returns false when there is no connection with that name
  async queueTransactionsForConnectionName(
    name: string,
    since?: Date,
    includeCurrentBalance?: boolean,
  ): Promise<boolean> {
    const connection = await ConnectionModel.find({ connection_name: name }).exec();
    if (connection.length === 0) {
      return false;
    }
    await this.queueTransactionsForConnection(
      connection[0],
      since,
      includeCurrentBalance,
    );
    return true;
  }

  // Returns false when there is no connection with that name
  async queueTransactionsForConnectionNameWayBack(name: string): Promise<boolean> {
    return this.queueTransactionsForConnectionName(
      name,
      dateDaysAgo(new Date(), TruelayerService.WAY_BACK_DAYS),
      true,
    );
  }

  private async queueTransactionsForConnection(
    connection: Connection,
    since?: Date,
    includeCurrentBalance?: boolean,
  ): Promise<void> {
    const logSuffix = `transactions for ${connection.connection_name} since ${since}`;
    logger.info(`Queueing ${logSuffix}`);
    try {
      // Every source is synced up to the same time, and last_synced only moves on to it once
      // they all have been, so a source that fails is tried again from the same point next time
      const now = new Date();
      const accessToken = await this.getAccessTokenForConnection(connection);
      const sources = this.mergeTransactionSources(
        connection.connection_name,
        connection.metadata.provider,
        connection.accounts,
        connection.cards,
      );
      await Promise.all(
        sources.map((source) => this.queueTransactionsForSource(
          accessToken.token,
          source,
          since ?? connection.last_synced,
          now,
          includeCurrentBalance ?? false,
        )),
      );
      await ConnectionModel.findOneAndUpdate(
        { connection_name: connection.connection_name },
        { last_synced: now },
      ).exec();
      logger.info(`Successfully queued ${logSuffix}`);
    } catch (err) {
      logger.error(
        `Something went wrong when queueing ${logSuffix}`,
      );
      throw err;
    }
  }

  async queueTransactionsForConnectionWayBack(connection: Connection): Promise<void> {
    await this.queueTransactionsForConnection(
      connection,
      dateDaysAgo(new Date(), TruelayerService.WAY_BACK_DAYS),
      true,
    );
  }

  private async queueTransactionsForSource(
    accessToken: string,
    source: TransactionSource,
    since: Date,
    until: Date,
    includeCurrentBalance: boolean,
  ): Promise<void> {
    const logSuffix = `transactions for ${this.getKeyForSource(source)} since ${since}`;
    logger.info(`Queueing ${logSuffix}`);
    try {
      const transactions = await this.getTransactions(
        accessToken,
        source,
        since,
        until,
      );
      const updatedSource = source;
      if (includeCurrentBalance || transactions.length > 0) {
        const balance = await this.getBalance(source.account_id, source.type, accessToken);
        updatedSource.balance = balance;
      }
      await this.publishTransactions({
        source: updatedSource,
        transactions,
        ...(includeCurrentBalance ? { all_pending_since: since.toISOString() } : {}),
      });
      logger.info(`Successfully queued ${logSuffix}`);
    } catch (err) {
      logger.error(
        `Something went wrong when queueing ${logSuffix}`,
      );
      throw err;
    }
  }

  private async getTokens(code: string): Promise<Tokens> {
    const requestHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    const requestBody = {
      client_id: config.truelayer.clientID,
      client_secret: config.truelayer.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: config.truelayer.redirectURI,
    };
    const response = await this.fetchWithRetry(`${config.truelayer.authOrigin}/connect/token`, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(requestBody),
    });
    await this.throwFetchErrorOrLog(response, 'tokens');

    const now = Date.now();
    const tokens = await this.parseJson(response, 'tokens');
    const accessToken: Token = {
      token: tokens.access_token,
      expires_in: new Date(now + (tokens.expires_in * 1000)),
    };
    const refreshToken: Token = {
      token: tokens.refresh_token,
      expires_in: new Date(now + (90 * 24 * 3600 * 1000)),
    };
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
    };
  }

  private async getConnectionMetadata(accessToken: string): Promise<Metadata> {
    const requestHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    const response = await this.fetchWithRetry(`${config.truelayer.apiOrigin}/data/v1/me`, {
      method: 'GET',
      headers: requestHeaders,
    });
    await this.throwFetchErrorOrLog(response, 'connection metadata');
    const metadata = (await this.parseJson(response, 'connection metadata')).results[0];
    return metadata;
  }

  private async getUserFullName(accessToken: string): Promise<string> {
    const requestHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    const response = await this.fetchWithRetry(`${config.truelayer.apiOrigin}/data/v1/info`, {
      method: 'GET',
      headers: requestHeaders,
    });
    await this.throwFetchErrorOrLog(response, 'user info');
    const info = (await this.parseJson(response, 'user info')).results[0];
    return info.full_name;
  }

  private async getTransactionSources(
    sourceType: 'account' | 'card',
    accessToken: string,
  ): Promise<Account[] | Card[]> {
    const requestHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    const response = await this.fetchWithRetry(`${config.truelayer.apiOrigin}/data/v1/${sourceType}s`, {
      method: 'GET',
      headers: requestHeaders,
    });
    if (response.status === 501) {
      return [];
    }
    const what = `${sourceType}s`;
    await this.throwFetchErrorOrLog(response, what);
    const sources: Account[] | Card[] = (await this.parseJson(response, what)).results;
    return sources;
  }

  private async getBalance(
    accountID: string,
    sourceType: 'account' | 'card',
    accessToken: string,
  ): Promise<number> {
    const requestHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    // Being sneaky and bypassing TrueLayer's one-hour cache by attaching a unique query param
    // Alternatively we could sync once every hour, but that's less fun :)
    const query = new URLSearchParams({
      t: new Date().toISOString(),
    });
    const response = await this.fetchWithRetry(
      `${config.truelayer.apiOrigin}/data/v1/${sourceType}s/${accountID}/balance?${query.toString()}`,
      {
        method: 'GET',
        headers: requestHeaders,
      },
    );
    const what = `balance for ${sourceType} with ID ${accountID}`;
    await this.throwFetchErrorOrLog(response, what);
    const balance = (await this.parseJson(response, what)).results[0];
    let { current } = balance;

    // Only noticed this issue with Monzo Flex since it uses a different sign convention.
    // Might work too for others (if any) using a negative sign convention for credit cards.
    if (sourceType === 'card' && typeof balance.available === 'number' && balance.available < 0) {
      current *= -1;
    }

    return current;
  }

  private mergeTransactionSources(
    name: string,
    provider: Provider,
    accounts: Account[],
    cards: Card[],
  ): TransactionSource[] {
    const sources: TransactionSource[] = [];
    accounts.forEach((account) => {
      sources.push({
        account_id: account.account_id,
        name: lunchMoneyName(account),
        ...(account.lunch_money_id ? { lunch_money_id: account.lunch_money_id } : {}),
        connection_name: name,
        type: 'account',
        sub_type: account.account_type,
        provider: provider.display_name,
        currency: account.currency,
      });
    });
    cards.forEach((card) => {
      sources.push({
        account_id: card.account_id,
        name: lunchMoneyName(card),
        ...(card.lunch_money_id ? { lunch_money_id: card.lunch_money_id } : {}),
        connection_name: name,
        type: 'card',
        sub_type: card.card_type,
        provider: provider.display_name,
        currency: card.currency,
      });
    });
    return sources;
  }

  private async saveConnection(
    connectionName: string,
    fullName: string,
    accessToken: Token,
    refreshToken: Token,
    metadata: Metadata,
    accounts: Account[],
    cards: Card[],
  ): Promise<Connection> {
    const filter = { connection_name: connectionName };
    const connection: Omit<Connection, 'connection_name'> = {
      full_name: fullName,
      access_token: {
        token: await encrypt(accessToken.token),
        expires_in: accessToken.expires_in,
      },
      refresh_token: {
        token: await encrypt(refreshToken.token),
        expires_in: refreshToken.expires_in,
      },
      metadata,
      accounts,
      cards,
      last_synced: new Date(),
    };
    await ConnectionModel.findOneAndUpdate(filter, connection, { upsert: true }).exec();
    logger.info(`Saved connection ${connectionName} to DB`);
    return { ...filter, ...connection };
  }

  private async updateTransactionSources(
    connection: Connection,
  ): Promise<void> {
    const accessToken = await this.getAccessTokenForConnection(connection);
    const name = connection.connection_name;
    const accounts = this.keepNames(name, connection.accounts, await this.getTransactionSources(
      'account',
      accessToken.token,
    ) as Account[]);
    const cards = this.keepNames(name, connection.cards, await this.getTransactionSources(
      'card',
      accessToken.token,
    ) as Card[]);
    const filter = { connection_name: connection.connection_name };
    await ConnectionModel.findOneAndUpdate(filter, { accounts, cards }).exec();
    logger.info(`Updated transaction sources for connection ${connection.connection_name}`);
  }

  private keepNames<T extends Account | Card>(
    connectionName: string,
    previous: T[],
    current: T[],
  ): T[] {
    // Saved accounts come from Mongo as documents; compare their plain values
    const saved = previous.map((source) => {
      const doc = source as T & { toObject?: () => T };
      return doc.toObject ? doc.toObject() : source;
    });
    const kept = keepLunchMoneyNames(saved, current);
    kept.forEach((source) => {
      if (source.lunch_money_name !== source.display_name) {
        logger.info(
          `${connectionName}: the bank now calls ${source.lunch_money_name} "${source.display_name}", `
          + 'still syncing it under its old name',
        );
      }
    });
    return kept;
  }

  private async getAccessTokenForConnection(
    connection: Connection,
  ): Promise<Token> {
    return this.getAccessToken(
      connection.connection_name,
      connection.access_token,
      connection.refresh_token,
    );
  }

  private async getAccessToken(
    connectionName: string,
    encryptedAccessToken: Token,
    encryptedRefreshToken: Token,
  ): Promise<Token> {
    if (this.shouldUseToken(encryptedAccessToken)) {
      return {
        token: await decrypt(encryptedAccessToken.token),
        expires_in: encryptedAccessToken.expires_in,
      };
    }
    if (this.shouldUseToken(encryptedRefreshToken)) {
      const refreshToken = await decrypt(encryptedRefreshToken.token);
      const newTokens = await this.refreshAccessToken(
        refreshToken,
        encryptedRefreshToken.expires_in,
      );
      await this.saveNewTokens(connectionName, newTokens);
      return newTokens.access_token;
    }
    throw new Error(`Cannot get access token for ${connectionName}`);
  }

  private shouldUseToken(token: Token): boolean {
    return token.expires_in.getTime() - Date.now() >= 30 * 1000;
  }

  // TrueLayer may send a new refresh token along with the access token. If so, the old one
  // stops working, so the new one is returned to be saved.
  private async refreshAccessToken(
    refreshToken: string,
    refreshTokenExpiry: Date,
  ): Promise<{ access_token: Token, refresh_token?: Token }> {
    const requestHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    const requestBody = {
      client_id: config.truelayer.clientID,
      client_secret: config.truelayer.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    };
    const response = await this.fetchWithRetry(`${config.truelayer.authOrigin}/connect/token`, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(requestBody),
    });
    await this.throwFetchErrorOrLog(response, 'access token');

    const now = Date.now();
    const tokens = await this.parseJson(response, 'access token');
    const accessToken: Token = {
      token: tokens.access_token,
      expires_in: new Date(now + (tokens.expires_in * 1000)),
    };
    if (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) {
      return { access_token: accessToken };
    }
    return {
      access_token: accessToken,
      refresh_token: {
        token: tokens.refresh_token,
        expires_in: typeof tokens.refresh_token_expires_in === 'number'
          ? new Date(now + (tokens.refresh_token_expires_in * 1000))
          : refreshTokenExpiry,
      },
    };
  }

  private async saveNewTokens(
    connectionName: string,
    newTokens: { access_token: Token, refresh_token?: Token },
  ): Promise<void> {
    const change: { access_token: Token, refresh_token?: Token } = {
      access_token: {
        token: await encrypt(newTokens.access_token.token),
        expires_in: newTokens.access_token.expires_in,
      },
    };
    if (newTokens.refresh_token) {
      change.refresh_token = {
        token: await encrypt(newTokens.refresh_token.token),
        expires_in: newTokens.refresh_token.expires_in,
      };
    }
    await ConnectionModel.findOneAndUpdate({ connection_name: connectionName }, change).exec();
    const saved = newTokens.refresh_token ? 'access and refresh tokens' : 'access token';
    logger.info(`Saved new ${saved} for ${connectionName} into DB`);
  }

  private async getTransactions(
    accessToken: string,
    source: TransactionSource,
    from: Date,
    to: Date,
  ): Promise<Transaction[]> {
    const query = new URLSearchParams({
      from: from.toISOString(),
      to: to.toISOString(),
    });
    const requestHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    const transactions = (await Promise.all([
      this.getPendingTransactions(source, query, requestHeaders),
      this.getClearedTransactions(source, query, requestHeaders),
    ])).flat();
    const count = transactions.length;
    logger.info(`Fetched ${count} transaction${count === 1 ? '' : 's'} for ${this.getKeyForSource(source)}`);
    return transactions;
  }

  private async getPendingTransactions(
    source: TransactionSource,
    query: URLSearchParams,
    requestHeaders: { Accept: string, Authorization: string },
  ): Promise<Transaction[]> {
    const key = this.getKeyForSource(source);
    const response = await this.fetchWithRetry(
      `${config.truelayer.apiOrigin}/data/v1/${source.type}s/${source.account_id}/transactions/pending?${query.toString()}`,
      {
        method: 'GET',
        headers: requestHeaders,
      },
    );
    const what = `pending transactions for ${key}`;
    await this.throwFetchErrorOrLog(response, what);
    const { results } = await this.parseJson(response, what);
    const transactions: Omit<Transaction, 'status'>[] = results ?? [];
    const count = transactions.length;
    logger.info(`Fetched ${count} pending transaction${count === 1 ? '' : 's'} for ${key}`);
    return transactions.map((transaction) => ({
      ...transaction,
      status: 'pending',
    }));
  }

  private async getClearedTransactions(
    source: TransactionSource,
    query: URLSearchParams,
    requestHeaders: { Accept: string, Authorization: string },
  ): Promise<Transaction[]> {
    const key = this.getKeyForSource(source);
    const response = await this.fetchWithRetry(
      `${config.truelayer.apiOrigin}/data/v1/${source.type}s/${source.account_id}/transactions?${query.toString()}`,
      {
        method: 'GET',
        headers: requestHeaders,
      },
    );
    const what = `cleared transactions for ${key}`;
    await this.throwFetchErrorOrLog(response, what);
    const { results } = await this.parseJson(response, what);
    const transactions: Omit<Transaction, 'status'>[] = results ?? [];
    const count = transactions.length;
    logger.info(`Fetched ${count} cleared transaction${count === 1 ? '' : 's'} for ${key}`);
    return transactions.map((transaction) => ({
      ...transaction,
      status: 'cleared',
    }));
  }

  private async publishTransactions(transactions: Transactions): Promise<void> {
    const key = this.getKeyForSource(transactions.source);
    const count = transactions.transactions.length;
    if (count === 0 && transactions.source.balance === undefined) {
      logger.info(`No transaction for ${key}, will ignore`);
      return;
    }
    await this.producer.connect();
    await this.producer.send({
      topic: config.kafka.topics.transactions,
      messages: [
        {
          key,
          value: JSON.stringify(transactions),
        },
      ],
    });
    logger.info(`Sent ${count} transaction${count === 1 ? '' : 's'} for ${key}`);
  }

  // Retry rate limits and 5xx (incl. HTML error pages) with backoff. 501 is TrueLayer's
  // "not supported for this provider" and is handled by callers, so it's left through.
  private async fetchWithRetry(url: string, options: RequestInit): Promise<Response> {
    const label = new URL(url).pathname;
    /* eslint-disable no-await-in-loop, no-continue */
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(url, options);
      } catch (err) {
        await this.backoff(attempt, label, `network error: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (response.status === 429 || (response.status >= 500 && response.status !== 501)) {
        await this.backoff(attempt, label, `status ${response.status}`);
        continue;
      }
      return response;
    }
    /* eslint-enable no-await-in-loop, no-continue */
  }

  private async backoff(attempt: number, what: string, reason: string): Promise<void> {
    if (attempt >= MAX_RETRIES) {
      throw new Error(`Gave up ${what} after ${attempt} attempts: ${reason}`);
    }
    const waitMs = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
    logger.warn(`Transient failure ${what} (attempt ${attempt}/${MAX_RETRIES}): ${reason}. Retrying in ${waitMs}ms`);
    await new Promise((resolve) => { setTimeout(resolve, waitMs); });
  }

  private async throwFetchErrorOrLog(response: Response, what: string): Promise<void> {
    if (response.status !== 200) {
      throw new Error(`An error occurred when fetching ${what}\n${await response.text()}`);
    }
    logger.info(`Got status ${response.status} fetching ${what}`);
  }

  // Guard against HTML/non-JSON bodies (e.g. proxy error pages) so we never blindly
  // JSON.parse them into a cryptic SyntaxError.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async parseJson(response: Response, what: string): Promise<any> {
    const body = await response.text();
    if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
      throw new Error(`Expected JSON for ${what} but got: ${snippet(body)}`);
    }
    return body ? JSON.parse(body) : {};
  }

  private getKeyForSource(source: TransactionSource): string {
    return `${source.connection_name}|${source.name}|${source.type}|${source.sub_type}|${source.currency}`;
  }
}

const truelayerService = new TruelayerService();
export default truelayerService;
