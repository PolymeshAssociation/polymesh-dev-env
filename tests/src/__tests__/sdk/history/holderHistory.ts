import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { BigNumber, Polymesh } from '@polymeshassociation/polymesh-sdk';
import {
  DefaultPortfolio,
  EventIdEnum,
  FungibleAsset,
  HistoricAssetTransaction,
  HistoricHolderTransaction,
  Identity,
  ModuleIdEnum,
  NumberedPortfolio,
  PermissionGroupType,
} from '@polymeshassociation/polymesh-sdk/types';
import { uuidToHex } from '@polymeshassociation/polymesh-sdk/utils';
import assert from 'assert';

import { TestFactory } from '~/helpers';
import { createAsset } from '~/sdk/assets/createAsset';
import { redeemTokens } from '~/sdk/assets/redeemTokens';
import { createPortfolio } from '~/sdk/identities/portfolios';
import { addIsNotBlocked, transferOnAffirmation } from '~/sdk/settlements/util';
import { awaitMiddlewareAtLatestBlock, awaitMiddlewareSynced, randomNonce } from '~/util';

let factory: TestFactory;

const asFungible = (rows: HistoricHolderTransaction[]): HistoricAssetTransaction[] =>
  rows.map((row) => {
    assert('amount' in row, 'expected a fungible Asset transaction');
    return row;
  });

const amounts = (rows: HistoricHolderTransaction[]): number[] =>
  asFungible(rows).map(({ amount }) => amount.toNumber());

/*
  The holder history of SDK v32: one paged read of every transfer a holder took part in, newest
  first, that can be narrowed to internal transfers, to the transfers an Instruction made, to one
  kind of Asset or to the Account that signed them.

  The issuer's Default Portfolio here sees, oldest first: an issuance of 1000, a move of 100 to a
  numbered Portfolio, a settlement leg of 10 to a counterparty and a redemption of 5.
*/
describe('holderHistory', () => {
  let sdk: Polymesh;
  let issuer: Identity;
  let issuerAddress: string;
  let counterPartyDid: string;
  let counterPartyAddress: string;
  let asset: FungibleAsset;
  let defaultPortfolio: DefaultPortfolio;
  let numberedPortfolio: NumberedPortfolio;

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    counterPartyAddress = factory.signingManager.addAccount({
      mnemonic: LocalSigningManager.generateAccount(),
    });
    ({
      results: [{ did: counterPartyDid }],
    } = await factory.createIdentityForAddresses([counterPartyAddress]));

    const signingIdentity = await sdk.getSigningIdentity();
    assert(signingIdentity);
    issuer = signingIdentity;
    const signingAccount = sdk.accountManagement.getSigningAccount();
    assert(signingAccount);
    issuerAddress = signingAccount.address;

    asset = await createAsset(sdk, { initialSupply: new BigNumber(1000) });
    await addIsNotBlocked(asset);

    defaultPortfolio = await issuer.portfolios.getPortfolio();
    numberedPortfolio = await createPortfolio(sdk, randomNonce(12));

    const moveTx = await defaultPortfolio.moveFunds({
      to: numberedPortfolio,
      items: [{ asset, amount: new BigNumber(100) }],
    });
    await moveTx.run();
    assert(moveTx.isSuccess);

    // settles on the counterparty's affirmation rather than at an end block, so the redemption
    // below is the newest row
    const counterParty = await sdk.identities.getIdentity({ did: counterPartyDid });
    const counterPartyPortfolio = await counterParty.portfolios.getPortfolio();

    await transferOnAffirmation(sdk, {
      asset,
      amount: new BigNumber(10),
      from: defaultPortfolio,
      to: counterPartyPortfolio,
      receiverAddress: counterPartyAddress,
    });

    await redeemTokens(asset, new BigNumber(5));

    await awaitMiddlewareAtLatestBlock(sdk);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should list a holder history newest first', async () => {
    const { data, count } = await defaultPortfolio.getTransactionHistory({ assetId: asset.id });

    expect(count?.toNumber()).toBe(4);
    expect(amounts(data)).toEqual([5, 10, 100, 1000]);

    const [redemption, settlement, move, issuance] = asFungible(data);

    expect(redemption.to).toBeNull();
    expect(redemption.from?.isEqual(defaultPortfolio)).toBe(true);

    expect(settlement.toIdentity?.did).toBe(counterPartyDid);
    expect(settlement.instructionId).toBeInstanceOf(BigNumber);

    expect(move.from?.isEqual(defaultPortfolio)).toBe(true);
    expect(move.to?.isEqual(numberedPortfolio)).toBe(true);
    expect(move.isInternalTransfer).toBe(true);
    expect(move.toPortfolioName).toEqual(expect.any(String));

    expect(issuance.from).toBeNull();
    expect(issuance.toIdentity?.did).toBe(issuer.did);
  });

  it('should page a holder history without repeating or skipping a row', async () => {
    const pages = await Promise.all(
      [0, 1, 2, 3].map((start) =>
        defaultPortfolio.getTransactionHistory({
          assetId: asset.id,
          size: new BigNumber(1),
          start: new BigNumber(start),
        })
      )
    );

    expect(pages.map(({ data }) => amounts(data)).flat()).toEqual([5, 10, 100, 1000]);
    expect(pages[0].next).toEqual(new BigNumber(1));
    expect(pages[3].next).toBeNull();
  });

  it('should keep only internal transfers, or only the others', async () => {
    const [internal, external] = await Promise.all([
      defaultPortfolio.getTransactionHistory({ assetId: asset.id, isInternalTransfer: true }),
      defaultPortfolio.getTransactionHistory({ assetId: asset.id, isInternalTransfer: false }),
    ]);

    expect(amounts(internal.data)).toEqual([100]);
    expect(amounts(external.data)).toEqual([5, 10, 1000]);
  });

  it('should keep only the transfers an Instruction made, or only the others', async () => {
    const [withInstruction, withoutInstruction] = await Promise.all([
      defaultPortfolio.getTransactionHistory({ assetId: asset.id, hasInstruction: true }),
      defaultPortfolio.getTransactionHistory({ assetId: asset.id, hasInstruction: false }),
    ]);

    expect(amounts(withInstruction.data)).toEqual([10]);
    expect(amounts(withoutInstruction.data)).toEqual([5, 100, 1000]);
  });

  it('should keep only one kind of Asset', async () => {
    const [nfts, fungibles] = await Promise.all([
      defaultPortfolio.getTransactionHistory({ assetId: asset.id, nonFungible: true }),
      defaultPortfolio.getTransactionHistory({ assetId: asset.id, nonFungible: false }),
    ]);

    expect(nfts.data).toHaveLength(0);
    expect(amounts(fungibles.data)).toEqual([5, 10, 100, 1000]);
  });

  it('should filter by the Account that signed, not by a holder', async () => {
    const [bySigner, byCounterParty] = await Promise.all([
      defaultPortfolio.getTransactionHistory({ assetId: asset.id, signer: issuerAddress }),
      numberedPortfolio.getTransactionHistory({ assetId: asset.id, signer: counterPartyAddress }),
    ]);

    // the settlement executes on the counterparty's affirmation, so the issuer signed the other three
    expect(amounts(bySigner.data)).toEqual([5, 100, 1000]);
    expect(byCounterParty.data).toHaveLength(0);
  });

  it('should read the same history across all of an Identity`s Portfolios', async () => {
    const { data } = await issuer.portfolios.getTransactionHistory({ assetId: asset.id });

    // the move appears once, as a transfer between two of the Identity's own Portfolios
    expect(amounts(data)).toEqual([5, 10, 100, 1000]);
  });

  it('should read the counterparty side of a settlement leg', async () => {
    const counterParty = await sdk.identities.getIdentity({ did: counterPartyDid });
    const counterPartyPortfolio = await counterParty.portfolios.getPortfolio();

    const { data } = await counterPartyPortfolio.getTransactionHistory({ assetId: asset.id });
    const [leg] = asFungible(data);

    expect(data).toHaveLength(1);
    expect(leg.amount).toEqual(new BigNumber(10));
    expect(leg.fromIdentity?.did).toBe(issuer.did);
    expect(leg.to?.isEqual(counterPartyPortfolio)).toBe(true);
  });

  it('should find an instruction by the Portfolio on one of its legs', async () => {
    const counterParty = await sdk.identities.getIdentity({ did: counterPartyDid });
    const counterPartyPortfolio = await counterParty.portfolios.getPortfolio();

    const [bySender, byReceiver, byUninvolved] = await Promise.all([
      sdk.settlements.getHistoricalInstructions({ asset, senderHolder: defaultPortfolio }),
      sdk.settlements.getHistoricalInstructions({ asset, receiverHolder: counterPartyPortfolio }),
      sdk.settlements.getHistoricalInstructions({ asset, senderHolder: numberedPortfolio }),
    ]);

    expect(bySender.data).toHaveLength(1);
    expect(byReceiver.data.map(({ id }) => id)).toEqual(bySender.data.map(({ id }) => id));
    expect(byUninvolved.data).toHaveLength(0);
  });

  it('should list an Account`s holder history', async () => {
    const account = sdk.accountManagement.getSigningAccount();
    assert(account);

    // the issuer holds the Asset in its Portfolios, not in the Account itself
    const result = await account.getAssetTransactions({ assetId: asset.id });

    expect(result.data).toHaveLength(0);
    expect(result.count?.toNumber()).toBe(0);
  });

  it('should list each Portfolio holding an Asset, with its frozen part', async () => {
    const { data } = await asset.assetHolders.getHoldings();

    const holdingOf = (portfolio: DefaultPortfolio | NumberedPortfolio) =>
      data.find(({ holder }) => 'isEqual' in holder && holder.isEqual(portfolio));

    const counterParty = await sdk.identities.getIdentity({ did: counterPartyDid });
    const counterPartyPortfolio = await counterParty.portfolios.getPortfolio();

    expect(holdingOf(defaultPortfolio)?.amount).toEqual(new BigNumber(885));
    expect(holdingOf(numberedPortfolio)?.amount).toEqual(new BigNumber(100));
    expect(holdingOf(counterPartyPortfolio)?.amount).toEqual(new BigNumber(10));

    data.forEach(({ frozen, frozenSince }) => {
      expect(frozen).toEqual(new BigNumber(0));
      expect(frozenSince).toBeNull();
    });
  });

  it('should page an Asset`s agent changes, one row per change', async () => {
    // the rows are the changes to the Asset's agents: the issuer joined when it created the Asset,
    // and the counterparty joins here
    const fullPermissions = await asset.permissions.getGroup({ type: PermissionGroupType.Full });
    const invite = await asset.permissions.inviteAgent({
      target: counterPartyDid,
      permissions: fullPermissions,
    });
    const authorization = await invite.run();
    assert(invite.isSuccess);

    const accept = await authorization.accept({ signingAccount: counterPartyAddress });
    await accept.run();
    assert(accept.isSuccess);
    await awaitMiddlewareSynced(accept, sdk);

    const all = await asset.getOperationHistory({});
    const firstPage = await asset.getOperationHistory({ size: new BigNumber(1) });

    expect(all.count).toEqual(new BigNumber(2));
    expect(all.data.map(({ identity }) => identity.did)).toEqual([counterPartyDid, issuer.did]);

    const blocks = all.data.map(({ event }) => event.blockNumber.toNumber());
    expect(blocks).toEqual([...blocks].sort((a, b) => b - a));

    expect(firstPage.data).toHaveLength(1);
    expect(firstPage.data[0].event).toEqual(all.data[0].event);
    expect(firstPage.next).toEqual(new BigNumber(1));
  });

  it('should find an event by what it involves and by its arguments', async () => {
    // refs name an Asset by its on-chain hex ID, not by the UUID the SDK gives it
    const byRef = await sdk.network.getEventByIndexedArgs({
      moduleId: ModuleIdEnum.Asset,
      eventId: EventIdEnum.AssetCreated,
      refs: [`asset:${uuidToHex(asset.id)}`],
    });
    const byRefAndIdentity = await sdk.network.getEventByIndexedArgs({
      moduleId: ModuleIdEnum.Asset,
      eventId: EventIdEnum.AssetCreated,
      refs: [`asset:${uuidToHex(asset.id)}`, `identity:${issuer.did}`],
    });
    const byOtherIdentity = await sdk.network.getEventByIndexedArgs({
      moduleId: ModuleIdEnum.Asset,
      eventId: EventIdEnum.AssetCreated,
      refs: [`asset:${uuidToHex(asset.id)}`, `identity:${counterPartyDid}`],
    });

    const byArgs = await sdk.network.getEventByIndexedArgs({
      moduleId: ModuleIdEnum.Asset,
      eventId: EventIdEnum.AssetCreated,
      args: { assetId: uuidToHex(asset.id), ownerDid: issuer.did },
    });

    assert(byRef);
    expect(byRefAndIdentity).toEqual(byRef);
    expect(byOtherIdentity).toBeNull();
    expect(byArgs).toEqual(byRef);

    const createdAt = await asset.createdAt();
    expect(createdAt?.blockNumber).toEqual(byRef.blockNumber);
  });

  it('should give each POLYX entry its movement and direction', async () => {
    const account = sdk.accountManagement.getSigningAccount();
    assert(account);

    const { data } = await account.getPolyxTransactions({ size: new BigNumber(10) });

    expect(data.length).toBeGreaterThan(0);
    data.forEach((entry) => {
      expect(entry.account.address).toBe(account.address);
      expect(entry.amount).toBeInstanceOf(BigNumber);
      expect(entry.direction).toEqual(expect.any(String));
      expect(entry.kind).toEqual(expect.any(String));
    });

    const blocks = data.map(({ blockNumber }) => blockNumber.toNumber());
    expect(blocks).toEqual([...blocks].sort((a, b) => b - a));
  });
});
