import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { BigNumber, Polymesh } from '@polymeshassociation/polymesh-sdk';
import {
  DividendDistribution,
  FungibleAsset,
  Identity,
} from '@polymeshassociation/polymesh-sdk/types';
import assert from 'assert';

import { TestFactory } from '~/helpers';
import { createAsset } from '~/sdk/assets/createAsset';
import { addIsNotBlocked, transferOnAffirmation } from '~/sdk/settlements/util';
import { awaitMiddlewareSynced, sleep } from '~/util';

let factory: TestFactory;

/*
  Since SDK v32 an Identity can list the Dividend Distribution payments it received across every
  Asset, each with the terms of its distribution.

  The holder holds 40 of the Asset's 100 units at the checkpoint, and is paid 2 of the currency per
  unit, less the default 10% withholding: 80, of which 72 reaches it. The issuer can't be paid by its own distribution: the
  chain refuses a transfer to oneself.
*/
describe('distributionPayments', () => {
  let sdk: Polymesh;
  let issuer: Identity;
  let holder: Identity;
  let asset: FungibleAsset;
  let currency: FungibleAsset;
  let distribution: DividendDistribution;

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    const signingIdentity = await sdk.getSigningIdentity();
    assert(signingIdentity);
    issuer = signingIdentity;

    const holderAddress = factory.signingManager.addAccount({
      mnemonic: LocalSigningManager.generateAccount(),
    });
    const {
      results: [{ did: holderDid }],
    } = await factory.createIdentityForAddresses([holderAddress]);
    holder = await sdk.identities.getIdentity({ did: holderDid });

    asset = await createAsset(sdk, { initialSupply: new BigNumber(100) });
    currency = await createAsset(sdk, { initialSupply: new BigNumber(1000) });
    await addIsNotBlocked(asset);

    await transferOnAffirmation(sdk, {
      asset,
      amount: new BigNumber(40),
      from: await issuer.portfolios.getPortfolio(),
      to: await holder.portfolios.getPortfolio(),
      receiverAddress: holderAddress,
    });

    const checkpointTx = await asset.checkpoints.create();
    const checkpoint = await checkpointTx.run();
    assert(checkpointTx.isSuccess);

    const paymentDate = new Date(Date.now() + 20_000);

    const configureTx = await asset.corporateActions.distributions.configureDividendDistribution({
      checkpoint,
      currency: currency.id,
      perShare: new BigNumber(2),
      maxAmount: new BigNumber(500),
      paymentDate,
      declarationDate: new Date(Date.now() - 60_000),
      description: 'Received payments',
      defaultTaxWithholding: new BigNumber(10),
    });
    distribution = await configureTx.run();
    assert(configureTx.isSuccess);

    await sleep(paymentDate.getTime() - Date.now() + 5_000);

    const payTx = await distribution.pay({ targets: [holder] });
    await payTx.run();
    assert(payTx.isSuccess);

    await awaitMiddlewareSynced(payTx, sdk);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should list a payment with the terms of its distribution', async () => {
    const { data } = await holder.getDistributionPayments({ asset });

    expect(data).toHaveLength(1);

    const [payment] = data;

    expect(payment.asset.id).toEqual(asset.id);
    expect(payment.distributionId).toEqual(distribution.id);
    expect(payment.currency).toEqual(currency.id);
    expect(payment.perShare).toEqual(new BigNumber(2));
    expect(payment.target.did).toEqual(holder.did);
    expect(payment.amount).toEqual(new BigNumber(80));
    // the withholding rate, in percent, not the amount withheld
    expect(payment.withheldTax).toEqual(new BigNumber(10));
    expect(payment.amountAfterTax).toEqual(new BigNumber(72));
    // the distribution is paid out of the issuer's Portfolio
    expect(payment.origin.owner.did).toEqual(issuer.did);
  });

  it('should keep only the payments of a distribution or a currency', async () => {
    const [byDistribution, byCurrency, byOtherCurrency] = await Promise.all([
      holder.getDistributionPayments({ asset, distributionId: distribution.id }),
      holder.getDistributionPayments({ asset, currency }),
      holder.getDistributionPayments({ asset, currency: asset }),
    ]);

    expect(byDistribution.data).toHaveLength(1);
    expect(byCurrency.data).toHaveLength(1);
    expect(byOtherCurrency.data).toHaveLength(0);
  });

  it('should refuse a distribution without its Asset', async () => {
    await expect(
      holder.getDistributionPayments({ distributionId: distribution.id })
    ).rejects.toThrow();
  });

  it('should list the same payment in the distribution`s payment history', async () => {
    const history = await distribution.getPaymentHistory();

    expect(history.data).toHaveLength(1);
    expect(history.data[0].target.did).toEqual(holder.did);
    expect(history.data[0].amount).toEqual(new BigNumber(80));
  });
});
