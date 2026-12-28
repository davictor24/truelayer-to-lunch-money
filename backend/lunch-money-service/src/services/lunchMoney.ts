import { Kafka, Consumer } from 'kafkajs';
import dayjs from 'dayjs';
import config from '../config';
import logger from '../utils/logger';
import UnprocessableMessageError from './unprocessableMessageError';

const MAX_RETRIES = 8;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 60000;
const DELETE_BATCH_SIZE = 100;
const INSERT_BATCH_SIZE = 500; // the most Lunch Money takes in one request
const LIST_PAGE_SIZE = 2000;
const PENDING_SUFFIX = '-pending';

const snippet = (body: string): string => body.replace(/\s+/g, ' ').trim().slice(0, 200);

type LunchMoneyAssetKey = string;
type LunchMoneyAssetID = number;
type LunchMoneyCategoryID = number;

interface Transactions {
  source: TransactionSource;
  transactions: Transaction[];
  // Set on full syncs: the pending transactions are all of them since this time
  all_pending_since?: string;
}

interface TransactionSource {
  account_id: string;
  name: string;
  // Our lasting ID for its Lunch Money account, missing for accounts not refreshed since it
  // was added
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

// A Lunch Money manual account
interface LunchMoneyAsset {
  type: string;
  subtype: string;
  name: string;
  display_name?: string;
  balance?: string;
  currency: string;
  institution_name: string;
  external_id?: string | null;
}

// The Lunch Money account a message is for
interface Target {
  id: LunchMoneyAssetID;
  key: LunchMoneyAssetKey;
  isCash: boolean;
  pendingCategoryID?: LunchMoneyCategoryID;
}

interface LunchMoneyTransactions {
  transactions: LunchMoneyTransaction[];
  apply_rules: boolean;
  skip_duplicates: boolean;
  skip_balance_update: boolean;
}

// A transaction as the v2 API lists it, only the fields used here
interface ListedTransaction {
  id: number;
  date: string;
  external_id: string | null;
  is_split_parent?: boolean;
  split_parent_id?: number | null;
  is_group_parent?: boolean;
  group_parent_id?: number | null;
}

interface LunchMoneyTransaction {
  date: string;
  amount: number | string;
  category_id?: LunchMoneyCategoryID;
  payee: string;
  currency: string;
  manual_account_id: number;
  status: 'reviewed' | 'unreviewed';
  external_id?: string;
}

export class LunchMoneyService {
  private static readonly PENDING_CATEGORY_NAME = 'Pending';

  private consumer: Consumer;

  private consumerConnected = false;

  constructor() {
    const kafka = new Kafka({
      clientId: 'lunch-money-service-1',
      brokers: config.kafka.brokers,
    });
    // Must outlast Lunch Money rate-limit waits (up to a minute each) within one message
    this.consumer = kafka.consumer({ groupId: 'lunch-money-service', sessionTimeout: 300000 });

    this.consumer.on(this.consumer.events.GROUP_JOIN, () => { this.consumerConnected = true; });
    this.consumer.on(this.consumer.events.DISCONNECT, () => { this.consumerConnected = false; });
    this.consumer.on(this.consumer.events.STOP, () => { this.consumerConnected = false; });
    this.consumer.on(this.consumer.events.CRASH, ({ payload }) => {
      this.consumerConnected = false;
      // A non-retriable crash stops the consumer but not the process; exit so k8s restarts us.
      if (!payload.restart) {
        process.exit(1);
      }
    });
  }

  isHealthy(): boolean {
    return this.consumerConnected;
  }

  async start(): Promise<void> {
    await this.startConsumer();
  }

  private async startConsumer(): Promise<void> {
    logger.info('Starting consumer');
    await this.consumer.connect();
    await this.consumer.subscribe({ topic: config.kafka.topics.transactions });
    await this.consumer.run({
      eachMessage: async ({ partition, message }) => {
        if (message.value) {
          let transactions: Transactions;
          try {
            transactions = JSON.parse(message.value.toString());
          } catch (err) {
            logger.error(
              `Skipping message at partition ${partition} offset ${message.offset}, `
              + `it is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
          }
          await this.processTransactions(transactions);
        }
      },
    });
  }

  private async processTransactions(transactions: Transactions): Promise<void> {
    try {
      const asset = this.transformTransactionSource(transactions.source);
      const assetKey = this.getKeyForAsset(asset);
      logger.info(`Processing for asset ${assetKey}`);

      // 1. Find the Lunch Money account and update its balance, or create it with the balance.
      // Accounts are looked up for every message, so changes in Lunch Money count straight away.
      const found = await this.findAsset(asset, assetKey);
      let assetID: LunchMoneyAssetID;
      if (found) {
        assetID = found.id;
        if (asset.balance) {
          logger.info(`New balance was specified for asset ${assetKey}, will update asset`);
          await this.updateAssetBalance(assetID, asset.balance, assetKey);
        } else {
          logger.info(`New balance was not specified for asset ${assetKey}`);
        }
      } else {
        assetID = await this.createAsset(asset);
      }

      const hasPending = transactions.transactions.some((t) => t.status !== 'cleared');
      const target: Target = {
        id: assetID,
        key: assetKey,
        isCash: asset.type === 'cash',
        pendingCategoryID: hasPending ? await this.getPendingCategoryID() : undefined,
      };

      // 2. Add the transactions, if there are any
      const count = transactions.transactions.length;
      if (count > 0) {
        const logSuffix = `${count} transaction${count === 1 ? '' : 's'} for asset ${assetKey}`;
        logger.info(`Processing ${logSuffix}`);
        const transformedTransactions = this.transformTransactions(transactions, target);
        // In order, stopping at the first failure
        for (let i = 0; i < transformedTransactions.length; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await this.insertTransactions(transformedTransactions[i]);
        }
        logger.info(`Successfully processed ${logSuffix}`);
      } else {
        logger.info(`No transactions to process for asset ${assetKey}`);
      }

      // 3. On a full sync, remove the pending transactions the bank no longer has
      if (transactions.all_pending_since) {
        await this.removeGonePendingTransactions(transactions, target);
      }
    } catch (err) {
      if (err instanceof UnprocessableMessageError) {
        // Return without rethrowing, so the message gets committed and is not retried forever
        const { source } = transactions;
        const sourceKey = `${source.connection_name}|${source.name}|${source.type}|${source.sub_type}|${source.currency}`;
        logger.error(`Skipping message for source ${sourceKey}, it can never be processed: ${err.message}`);
        return;
      }
      logger.error(err instanceof Error ? err.stack : String(err));
      // Rethrow error, so the message doesn't get committed
      throw err;
    }
  }

  private transformTransactionSource(source: TransactionSource): LunchMoneyAsset {
    const sourceType = source.type.toLowerCase();
    let typeName: string;
    if (sourceType === 'account') {
      typeName = 'cash';
    } else if (sourceType === 'card') {
      typeName = 'credit';
    } else {
      throw new UnprocessableMessageError('Invalid transaction source type');
    }

    const sourceSubtype = source.sub_type.toLowerCase();
    let subtypeName: string;
    if (sourceSubtype === 'transaction' || sourceSubtype === 'business_transaction') {
      subtypeName = 'checking';
    } else if (sourceSubtype === 'savings' || sourceSubtype === 'business_savings') {
      subtypeName = 'savings';
    } else if (sourceSubtype === 'credit') {
      subtypeName = 'credit card';
    } else {
      throw new UnprocessableMessageError('Invalid transaction source subtype');
    }

    return {
      type: typeName,
      subtype: subtypeName,
      name: source.name,
      display_name: source.name,
      balance: typeof source.balance === 'number' && !Number.isNaN(source.balance)
        ? String(source.balance)
        : undefined,
      currency: source.currency.toLowerCase(),
      // Abusing the intention of this field,
      // but it organises everything very nicely.
      institution_name: source.connection_name,
      ...(source.lunch_money_id ? { external_id: source.lunch_money_id } : {}),
    };
  }

  private transformTransactions(
    transactions: Transactions,
    target: Target,
  ): LunchMoneyTransactions[] {
    const clearedTransactions: LunchMoneyTransaction[] = [];
    const pendingTransactions: LunchMoneyTransaction[] = [];
    transactions.transactions.forEach((transaction) => {
      const transformedTransaction = this.transformTransaction(transaction, target);
      if (transaction.status === 'cleared') {
        clearedTransactions.push(transformedTransaction);
      } else {
        pendingTransactions.push(transformedTransaction);
      }
    });
    logger.info(
      `Transformed ${clearedTransactions.length} cleared transactions `
      + `and ${pendingTransactions.length} pending transactions `
      + `for asset ${target.key}`,
    );

    // Sent in batches: Lunch Money adds the new ones and skips any whose external_id is
    // already in the account. Cleared ones go first, with rules applied. Transactions without
    // an external_id go in their own batches, matched on date, payee and amount instead.
    return [
      ...this.batches(clearedTransactions, true, target),
      ...this.batches(pendingTransactions, false, target),
    ];
  }

  private batches(
    transactions: LunchMoneyTransaction[],
    applyRules: boolean,
    target: Target,
  ): LunchMoneyTransactions[] {
    // Lunch Money refuses a whole batch that has the same external_id twice
    const seen = new Set<string>();
    const unique = transactions.filter((transaction) => {
      const id = transaction.external_id;
      if (!id) {
        return true;
      }
      if (seen.has(id)) {
        logger.warn(`Leaving out a second transaction with external_id ${id}`);
        return false;
      }
      seen.add(id);
      return true;
    });
    const withoutID = unique
      .filter((transaction) => this.shouldSkipDuplicates(transaction, target));
    const withID = unique.filter((transaction) => !withoutID.includes(transaction));
    const groups: [LunchMoneyTransaction[], boolean][] = [[withID, false], [withoutID, true]];
    const result: LunchMoneyTransactions[] = [];
    groups.forEach(([group, skipDuplicates]) => {
      for (let i = 0; i < group.length; i += INSERT_BATCH_SIZE) {
        result.push({
          transactions: group.slice(i, i + INSERT_BATCH_SIZE),
          apply_rules: applyRules,
          skip_duplicates: skipDuplicates,
          skip_balance_update: true,
        });
      }
    });
    return result;
  }

  // Lunch Money counts a positive amount as money going out. Banks send money out of an
  // account as negative, so account amounts are flipped. Cards already send purchases as positive.
  private transformTransaction(
    transaction: Transaction,
    target: Target,
  ): LunchMoneyTransaction {
    let categoryID;
    let payee = transaction.description;
    let externalID = transaction.normalised_provider_transaction_id;
    if (transaction.status === 'pending') {
      categoryID = target.pendingCategoryID;
      payee = `${transaction.description} - Pending`;
      if (externalID) {
        externalID = `${externalID}-pending`;
      }
    }

    return {
      // Lunch Money seems to not track transaction time (only date)
      // and seems to have no concept of time zone for users.
      // dayjs uses the local timezone by default when formatting,
      // so we always send the correct date
      // (assuming this server is running in the account owner's timezone).
      date: dayjs(transaction.timestamp).format('YYYY-MM-DD'),
      amount: target.isCash ? -transaction.amount : transaction.amount,
      category_id: categoryID,
      payee,
      currency: transaction.currency.toLowerCase(),
      manual_account_id: target.id,
      status: 'reviewed',
      external_id: externalID,
    };
  }

  // Pending transactions are added as their own rows, and the bank sends the cleared one
  // separately, often with a different ID. A full sync has every pending transaction since
  // all_pending_since, so a pending row that is not among them has gone and is removed.
  // Rows dated on that first day are left for the next night, as the bank may count that
  // day differently. Failing here never stops the sync: it is tried again the next night.
  private async removeGonePendingTransactions(
    transactions: Transactions,
    target: Target,
  ): Promise<void> {
    const assetKey = target.key;
    const since = dayjs(transactions.all_pending_since);
    if (!since.isValid()) {
      logger.warn(`Not removing pending transactions for asset ${assetKey}: bad all_pending_since`);
      return;
    }
    const firstDay = since.format('YYYY-MM-DD');
    const stillPending = new Set(transactions.transactions
      .filter((transaction) => transaction.status === 'pending')
      .map((transaction) => this.transformTransaction(transaction, target).external_id)
      .filter((externalID): externalID is string => Boolean(externalID)));
    try {
      const rows = await this.listTransactions(target);
      const gone = rows.filter((row) => row.external_id
        && row.external_id.endsWith(PENDING_SUFFIX)
        && !stillPending.has(row.external_id)
        && row.date !== firstDay
        && !row.is_split_parent && !row.split_parent_id
        && !row.is_group_parent && !row.group_parent_id);
      if (gone.length === 0) {
        return;
      }
      const count = `${gone.length} pending transaction${gone.length === 1 ? '' : 's'}`;
      if (config.lunchMoney.pendingCleanupDryRun) {
        const examples = gone.slice(0, 5).map((row) => `${row.id} ${row.date} ${row.external_id}`);
        logger.info(`Dry run: would remove ${count} for asset ${assetKey}: ${examples.join(', ')}`);
        return;
      }
      for (let i = 0; i < gone.length; i += DELETE_BATCH_SIZE) {
        const ids = gone.slice(i, i + DELETE_BATCH_SIZE).map((row) => row.id);
        // eslint-disable-next-line no-await-in-loop
        await this.deleteTransactions(ids);
      }
      logger.info(`Removed ${count} that have gone from asset ${assetKey}`);
    } catch (err) {
      logger.error(`Could not remove gone pending transactions for asset ${assetKey}: `
        + `${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async listTransactions(target: Target): Promise<ListedTransaction[]> {
    const rows: ListedTransaction[] = [];
    for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
      const query = new URLSearchParams({
        manual_account_id: String(target.id),
        start_date: '2000-01-01',
        end_date: dayjs().add(1, 'year').format('YYYY-MM-DD'),
        limit: String(LIST_PAGE_SIZE),
        offset: String(offset),
      });
      // eslint-disable-next-line no-await-in-loop
      const page = await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/transactions?${query}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.lunchMoney.accessToken}` },
      }, `listing transactions for asset ${target.key}`);
      rows.push(...(page.transactions ?? []));
      if (!page.has_more) {
        return rows;
      }
    }
  }

  private async deleteTransactions(ids: number[]): Promise<void> {
    await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/transactions`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${config.lunchMoney.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ids }),
    }, `removing ${ids.length} transactions`);
  }

  private shouldSkipDuplicates(transaction: LunchMoneyTransaction, target: Target): boolean {
    // De-duplication by external_id should be enough, if one is present
    const shouldSkip = !transaction.external_id;
    // Most sources should provide external IDs, so we want to know if any doesn't
    // and we end up skipping duplicates
    if (shouldSkip) {
      logger.warn(`Will skip duplicates for transaction for ${target.key}`);
    }
    return shouldSkip;
  }

  private async getPendingCategoryID(): Promise<LunchMoneyCategoryID> {
    const getCategoriesRequestHeaders = {
      Authorization: `Bearer ${config.lunchMoney.accessToken}`,
    };
    const { categories } = await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/categories?format=flattened`, {
      method: 'GET',
      headers: getCategoriesRequestHeaders,
    }, 'fetching categories');
    logger.info('Fetched categories');
    for (let i = 0; i < categories.length; i += 1) {
      if (categories[i].name === LunchMoneyService.PENDING_CATEGORY_NAME) {
        logger.info('Successfully fetched pending category');
        return categories[i].id;
      }
    }

    logger.info('Pending category does not exist, will create');
    const createCategoriesRequestHeaders = {
      Authorization: `Bearer ${config.lunchMoney.accessToken}`,
      'Content-Type': 'application/json',
    };
    const createCategoriesRequestBody = {
      name: LunchMoneyService.PENDING_CATEGORY_NAME,
      exclude_from_budget: true,
      exclude_from_totals: true,
    };
    const created = await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/categories`, {
      method: 'POST',
      headers: createCategoriesRequestHeaders,
      body: JSON.stringify(createCategoriesRequestBody),
    }, 'creating pending category');
    logger.info('Created pending category');
    return created.id;
  }

  private async getAssets(): Promise<(LunchMoneyAsset & { id: LunchMoneyAssetID })[]> {
    const requestHeaders = {
      Authorization: `Bearer ${config.lunchMoney.accessToken}`,
    };
    const { manual_accounts: assets } = await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/manual_accounts`, {
      method: 'GET',
      headers: requestHeaders,
    }, 'fetching assets');
    const count = assets.length;
    logger.info(`Fetched ${count} asset${count === 1 ? '' : 's'}`);
    return assets;
  }

  private async createAsset(asset: LunchMoneyAsset): Promise<LunchMoneyAssetID> {
    const assetKey = this.getKeyForAsset(asset);
    const requestHeaders = {
      Authorization: `Bearer ${config.lunchMoney.accessToken}`,
      'Content-Type': 'application/json',
    };
    const requestBody = {
      ...asset,
      balance: asset.balance ?? '0',
    };
    const created = await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/manual_accounts`, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(requestBody),
    }, `creating asset ${assetKey}`);
    logger.info(`Created asset ${assetKey}`);
    return created.id;
  }

  private async updateAssetBalance(
    assetID: LunchMoneyAssetID,
    balance: string,
    assetKey: LunchMoneyAssetKey,
  ): Promise<void> {
    const requestHeaders = {
      Authorization: `Bearer ${config.lunchMoney.accessToken}`,
      'Content-Type': 'application/json',
    };
    await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/manual_accounts/${assetID}`, {
      method: 'PUT',
      headers: requestHeaders,
      body: JSON.stringify({ balance }),
    }, `updating balance for asset ${assetKey}`);
    logger.info(`Updated balance for asset ${assetKey}`);
  }

  private async insertTransactions(transactions: LunchMoneyTransactions): Promise<void> {
    const count = transactions.transactions.length;
    if (count === 0) {
      return;
    }
    const requestHeaders = {
      Authorization: `Bearer ${config.lunchMoney.accessToken}`,
      'Content-Type': 'application/json',
    };
    // A transaction whose external_id is already in the account is skipped, not an error
    await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/transactions`, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(transactions),
    }, 'inserting transactions');
  }

  private getKeyForAsset(asset: LunchMoneyAsset): LunchMoneyAssetKey {
    return `${asset.institution_name}|${asset.name}|${asset.type}|${asset.subtype}|${asset.currency}`;
  }

  // The account with our lasting ID, or else the one with the same name and kind. An account
  // found by name is given the ID, so it is found by it from then on, whatever its name.
  private async findAsset(
    asset: LunchMoneyAsset,
    assetKey: LunchMoneyAssetKey,
  ): Promise<(LunchMoneyAsset & { id: LunchMoneyAssetID }) | undefined> {
    const assets = await this.getAssets();
    if (asset.external_id) {
      const byID = assets.find((candidate) => candidate.external_id === asset.external_id);
      if (byID) {
        return byID;
      }
    }
    const byKey = assets.find((candidate) => this.getKeyForAsset(candidate) === assetKey);
    if (byKey && asset.external_id) {
      await this.setAssetExternalID(byKey.id, asset.external_id, assetKey);
    }
    return byKey;
  }

  private async setAssetExternalID(
    assetID: LunchMoneyAssetID,
    externalID: string,
    assetKey: LunchMoneyAssetKey,
  ): Promise<void> {
    await this.fetchJson(`${config.lunchMoney.apiOrigin}/v2/manual_accounts/${assetID}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${config.lunchMoney.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ external_id: externalID }),
    }, `setting the ID of asset ${assetKey}`);
    logger.info(`Asset ${assetKey} is now found by its ID ${externalID}`);
  }

  // Retry transient failures (429, 5xx/HTML error pages, network) with backoff so an
  // HTML body never reaches JSON.parse. Throws on 4xx or once retries run out.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async fetchJson(url: string, options: RequestInit, what: string): Promise<any> {
    /* eslint-disable no-await-in-loop, no-continue */
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(url, options);
      } catch (err) {
        await this.backoff(attempt, what, `network error: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      if (response.status === 429) {
        const reset = response.headers.get('X-Ratelimit-Reset');
        const resetMs = reset
          ? Math.max(0, parseInt(reset, 10) * 1000 - Date.now()) + 100
          : undefined;
        await this.backoff(attempt, what, 'rate limited', resetMs);
        continue;
      }

      const body = await response.text();

      // 5xx incl. Heroku/Cloudflare HTML error pages — transient.
      if (response.status >= 500) {
        await this.backoff(attempt, what, `upstream ${response.status}: ${snippet(body)}`);
        continue;
      }
      if (response.status > 299) {
        throw new Error(`Error ${what}: ${response.status} ${snippet(body)}`);
      }

      // 2xx with an empty body (e.g. a 204) is a success, whatever the content type.
      if (body.trim() === '') {
        return {};
      }

      // 2xx but not JSON (e.g. a proxied HTML page) — transient.
      if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
        await this.backoff(attempt, what, `non-JSON response: ${snippet(body)}`);
        continue;
      }
      try {
        return JSON.parse(body);
      } catch {
        await this.backoff(attempt, what, `unparseable JSON: ${snippet(body)}`);
      }
    }
    /* eslint-enable no-await-in-loop, no-continue */
  }

  private async backoff(
    attempt: number,
    what: string,
    reason: string,
    overrideMs?: number,
  ): Promise<void> {
    if (attempt >= MAX_RETRIES) {
      throw new Error(`Gave up ${what} after ${attempt} attempts: ${reason}`);
    }
    // An unusable override (e.g. a reset header that isn't a number) falls back to the backoff
    const waitMs = overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs >= 0
      ? overrideMs
      : Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
    logger.warn(`Transient failure ${what} (attempt ${attempt}/${MAX_RETRIES}): ${reason}. Retrying in ${waitMs}ms`);
    await new Promise((resolve) => { setTimeout(resolve, waitMs); });
  }
}

const lunchMoneyService = new LunchMoneyService();
export default lunchMoneyService;
