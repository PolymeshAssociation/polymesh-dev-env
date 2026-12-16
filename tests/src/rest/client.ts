import fetch from 'cross-fetch';

import { Accounts } from '~/rest/accounts';
import { Assets } from '~/rest/assets';
import { Claims } from '~/rest/claims/client';
import { TxBase } from '~/rest/common';
import { Compliance } from '~/rest/compliance';
import { CorporateActions } from '~/rest/corporate-actions';
import { Identities } from '~/rest/identities';
import { RestErrorResult } from '~/rest/interfaces';
import { Network } from '~/rest/network';
import { Nfts } from '~/rest/nfts';
import { Portfolios } from '~/rest/portfolios';
import { Settlements } from '~/rest/settlements';
import { Subsidy } from '~/rest/subsidy';
import { TickerReservations } from '~/rest/tickerReservations';

import { Checkpoints } from './checkpoints';

export class RestClient {
  public accounts: Accounts;
  public assets: Assets;
  public nfts: Nfts;
  public compliance: Compliance;
  public identities: Identities;
  public settlements: Settlements;
  public subsidy: Subsidy;
  public tickerReservations: TickerReservations;
  public portfolios: Portfolios;
  public claims: Claims;
  public network: Network;
  public checkpoints: Checkpoints;
  public corporateActions: CorporateActions;

  constructor(public baseUrl: string) {
    this.accounts = new Accounts(this);
    this.assets = new Assets(this);
    this.nfts = new Nfts(this);
    this.compliance = new Compliance(this);
    this.identities = new Identities(this);
    this.settlements = new Settlements(this);
    this.subsidy = new Subsidy(this);
    this.tickerReservations = new TickerReservations(this);
    this.portfolios = new Portfolios(this);
    this.claims = new Claims(this);
    this.network = new Network(this);
    this.checkpoints = new Checkpoints(this);
    this.corporateActions = new CorporateActions(this);
  }

  public async get<T = unknown>(path: string): Promise<T> {
    const url = new URL(path, this.baseUrl).href;

    const method = 'GET';

    return this.fetch(url, method) as Promise<T>;
  }

  public async post<T = unknown>(path: string, body: Record<string, unknown>): Promise<T> {
    const url = new URL(path, this.baseUrl).href;
    const method = 'POST';
    return this.fetch(url, method, body) as Promise<T>;
  }

  public async postDelete<T = unknown>(path: string, txBase: TxBase): Promise<T> {
    const url = new URL(
      `${path}?signer=${txBase.options.signer}&processMode=${txBase.options.processMode}`,
      this.baseUrl
    ).href;
    const method = 'POST';
    return this.fetch(url, method) as Promise<T>;
  }

  private async fetch(
    url: string,
    method: string,
    reqBody?: Record<string, unknown>
  ): Promise<unknown> {
    const body = JSON.stringify(reqBody ?? undefined);

    const response = await fetch(url, {
      headers: [['Content-Type', 'application/json']],
      method,
      body,
    });

    const text = await response.text();
    const payload = text ? JSON.parse(text) : undefined;

    if (!response.ok) {
      return {
        ...(typeof payload === 'object' && payload !== null
          ? payload
          : { message: String(payload) }),
        statusCode: response.status,
        error:
          (typeof payload === 'object' && payload !== null && 'error' in payload
            ? payload.error
            : response.statusText) || 'Error',
      } as RestErrorResult;
    }

    return payload;
  }

  public async getTransactionDetails<T = Record<string, unknown>>(txHash: string): Promise<T> {
    return this.get(`/transactions/${txHash}/details`);
  }

  public async submitTransaction<T = unknown>(body: Record<string, unknown>): Promise<T> {
    return this.post('/transactions/submit', body);
  }

  public async pingForTransaction(txHash: string, times: number): Promise<unknown> {
    const url = new URL(`/transactions/${txHash}/details`, this.baseUrl).href;

    // ping specified times to check if given transaction is in SQ (wait until 200 response)
    let i = 0;
    let success = false;

    while (i < times && !success) {
      const response = await fetch(url, { method: 'GET' });
      if (response.status === 200) {
        success = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));

      i++;
    }

    return success;
  }
}
