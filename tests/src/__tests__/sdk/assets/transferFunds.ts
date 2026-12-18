import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { BigNumber, Polymesh } from '@polymeshassociation/polymesh-sdk';
import {
  FungibleAsset,
  Identity,
  KnownNftType,
  MetadataType,
  NftCollection,
  NumberedPortfolio,
  ReceiverAffirmationRequirement,
} from '@polymeshassociation/polymesh-sdk/types';
import { uuidToHex } from '@polymeshassociation/polymesh-sdk/utils';

import { TestFactory } from '~/helpers';
import { connectionQuery, expectConsistentPaging, expectOrdered, subquery } from '~/helpers/subquery';
import { createAsset } from '~/sdk/assets/createAsset';
import { createNftCollection } from '~/sdk/assets/createNftCollection';
import { createPortfolio } from '~/sdk/identities/portfolios';
import { awaitMiddlewareAtLatestBlock, randomNonce } from '~/util';

let factory: TestFactory;

describe('transferFunds', () => {
  let sdk: Polymesh;
  let asset: FungibleAsset;
  let collection: NftCollection;
  let sender: Identity;
  let senderPortfolio: NumberedPortfolio;
  let receiver: Identity;
  let receiverAddress: string;
  let affirmedInstructionId: string;

  const amount = new BigNumber(10);

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    const signingIdentity = await sdk.getSigningIdentity();
    if (!signingIdentity) {
      throw new Error('the SDK should have a signing Identity');
    }
    sender = signingIdentity;

    receiverAddress = factory.signingManager.addAccount({
      mnemonic: LocalSigningManager.generateAccount(),
    });

    const {
      results: [{ did: receiverDid }],
    } = await factory.createIdentityForAddresses([receiverAddress]);

    receiver = await sdk.identities.getIdentity({ did: receiverDid });

    asset = await createAsset(sdk, {
      initialSupply: new BigNumber(1000),
      isDivisible: true,
    });

    collection = await createNftCollection(sdk, {
      ticker: factory.nextTicker(),
      nftType: KnownNftType.Derivative,
      collectionKeys: [
        {
          type: MetadataType.Local,
          name: 'img',
          spec: { url: 'https://example.com/nft/{id}' },
        },
      ],
    });

    const [pauseAssetCompliance, pauseCollectionCompliance] = await Promise.all([
      asset.compliance.requirements.pause(),
      collection.compliance.requirements.pause(),
    ]);

    await pauseAssetCompliance.run();
    await pauseCollectionCompliance.run();

    const issueNftTx = await collection.issue({
      metadata: [
        {
          type: MetadataType.Local,
          id: new BigNumber(1),
          value: 'https://example.com/nft/1',
        },
      ],
    });
    await issueNftTx.run();

    senderPortfolio = await createPortfolio(sdk, randomNonce(12));
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should settle immediately and resolve to undefined within the same Identity', async () => {
    const transferTx = await sdk.assets.transferFunds({
      asset,
      amount,
      from: await sender.portfolios.getPortfolio(),
      to: senderPortfolio,
    });

    const result = await transferTx.run();

    expect(transferTx.isSuccess).toBe(true);
    expect(result).toBeUndefined();

    const [{ total }] = await senderPortfolio.getAssetBalances({ assets: [asset] });
    expect(total).toEqual(amount);
  });

  it('should settle immediately when the receiver auto-affirms', async () => {
    await expect(receiver.isMandatoryReceiverAffirmationEnabled()).resolves.toBe(false);

    const transferTx = await sdk.assets.transferFunds({
      asset,
      amount,
      from: await sender.portfolios.getPortfolio(),
      to: await receiver.portfolios.getPortfolio(),
    });

    const result = await transferTx.run();

    expect(transferTx.isSuccess).toBe(true);
    expect(result).toBeUndefined();

    const [{ total }] = await (
      await receiver.portfolios.getPortfolio()
    ).getAssetBalances({ assets: [asset] });
    expect(total).toEqual(amount);
  });

  it('should resolve to a pending Instruction when the receiver must affirm', async () => {
    const requireAffirmationTx = await receiver.setMandatoryReceiverAffirmation(
      { requirement: ReceiverAffirmationRequirement.Required },
      { signingAccount: receiverAddress }
    );
    await requireAffirmationTx.run();

    expect(requireAffirmationTx.isSuccess).toBe(true);
    await expect(receiver.isMandatoryReceiverAffirmationEnabled()).resolves.toBe(true);

    const transferTx = await sdk.assets.transferFunds({
      asset,
      amount,
      from: await sender.portfolios.getPortfolio(),
      to: await receiver.portfolios.getPortfolio(),
      memo: 'awaiting affirmation',
    });

    const instruction = await transferTx.run();

    expect(transferTx.isSuccess).toBe(true);
    expect(instruction).toBeDefined();

    if (!instruction) {
      throw new Error(
        'a cross-Identity transfer awaiting affirmation should return an Instruction'
      );
    }

    await expect(instruction.isPending()).resolves.toBe(true);
    affirmedInstructionId = instruction.id.toString();

    const affirmTx = await instruction.affirm({}, { signingAccount: receiverAddress });
    await affirmTx.run();

    expect(affirmTx.isSuccess).toBe(true);
  });

  it('should settle immediately again once the receiver pre-approves the asset', async () => {
    const preApproveTx = await asset.settlements.preApprove({ signingAccount: receiverAddress });
    await preApproveTx.run();

    expect(preApproveTx.isSuccess).toBe(true);
    await expect(receiver.isAssetPreApproved(asset)).resolves.toBe(true);

    const transferTx = await sdk.assets.transferFunds({
      asset,
      amount,
      from: await sender.portfolios.getPortfolio(),
      to: await receiver.portfolios.getPortfolio(),
    });

    const result = await transferTx.run();

    expect(transferTx.isSuccess).toBe(true);
    expect(result).toBeUndefined();
  });

  it('should transfer an NFT between Identities', async () => {
    const preApproveTx = await collection.settlements.preApprove({
      signingAccount: receiverAddress,
    });
    await preApproveTx.run();

    const transferTx = await sdk.assets.transferFunds({
      asset: collection,
      nfts: [new BigNumber(1)],
      from: await sender.portfolios.getPortfolio(),
      to: await receiver.portfolios.getPortfolio(),
    });

    const result = await transferTx.run();

    expect(transferTx.isSuccess).toBe(true);
    expect(result).toBeUndefined();

    const receiverPortfolio = await receiver.portfolios.getPortfolio();
    const holdings = await receiverPortfolio.getCollections({ collections: [collection] });

    expect(holdings[0].free.map(({ id }) => id.toNumber())).toContain(1);
  });

  /*
    After its issuance the asset moved once inside the sender's Identity and twice to the receiver.
    The transfer the receiver had to affirm moved nothing: `transferFunds` creates a manually
    settled Instruction, which waits to be executed once both sides affirm, and nothing executes it
  */
  describe('SubQuery', () => {
    interface AssetMovement {
      id: string;
      amount: string;
      eventId: string;
      fromIdentityId: string | null;
      toIdentityId: string | null;
      toPortfolioId: string | null;
      isInternalTransfer: boolean | null;
      instructionId: string | null;
      instructionMemo: string | null;
    }

    const micro = (units: BigNumber): string => units.shiftedBy(6).toFixed(0);

    beforeAll(async () => {
      await awaitMiddlewareAtLatestBlock(sdk);
    });

    it("should page through the asset's movements in the order they happened", async () => {
      const movements = await expectConsistentPaging<AssetMovement>(
        connectionQuery(
          'assetTransactions',
          'id amount eventId fromIdentityId toIdentityId toPortfolioId isInternalTransfer instructionId instructionMemo',
          'filter: { assetId: { equalTo: $assetId } }, orderBy: [CREATED_EVENT_ID_ASC]',
          '$assetId: String!'
        ),
        'assetTransactions',
        { assetId: uuidToHex(asset.id) },
        2
      );

      expect(movements).toHaveLength(4);

      const [issuance, internal, ...toReceiver] = movements;

      expect(issuance).toEqual(
        expect.objectContaining({
          amount: micro(new BigNumber(1000)),
          eventId: 'Issued',
          fromIdentityId: null,
          toIdentityId: sender.did,
        })
      );
      expect(internal).toEqual(
        expect.objectContaining({
          amount: micro(amount),
          fromIdentityId: sender.did,
          toIdentityId: sender.did,
          toPortfolioId: `${sender.did}/${senderPortfolio.id.toString()}`,
          isInternalTransfer: true,
        })
      );
      toReceiver.forEach((movement) =>
        expect(movement).toEqual(
          expect.objectContaining({
            amount: micro(amount),
            fromIdentityId: sender.did,
            toIdentityId: receiver.did,
          })
        )
      );
      expect(toReceiver).toHaveLength(2);
      expect(toReceiver.map(({ instructionId }) => instructionId)).not.toContain(
        affirmedInstructionId.padStart(10, '0')
      );

      // affirmed by both sides, but never executed
      const { instructions } = await subquery<{
        instructions: { nodes: { status: string; type: string; memo: string }[] };
      }>(
        `query AffirmedInstruction($id: String!) {
          instructions(filter: { id: { equalTo: $id } }) {
            nodes { status type memo }
          }
        }`,
        { id: affirmedInstructionId.padStart(10, '0') }
      );

      expect(instructions.nodes).toEqual([
        { status: 'Created', type: 'SettleManual', memo: 'awaiting affirmation' },
      ]);
    });

    it("should filter, order and aggregate the asset's movements", async () => {
      const { byAmount, toReceiver, transfersOnly, internalOnly, perReceiver } = await subquery<{
        byAmount: { nodes: { amount: string }[] };
        toReceiver: { totalCount: number };
        transfersOnly: { totalCount: number };
        internalOnly: { totalCount: number };
        perReceiver: { groupedAggregates: { keys: string[]; sum: { amount: string } }[] };
      }>(
        `query Movements($assetId: String!, $receiver: String!, $issued: BigFloat!) {
          byAmount: assetTransactions(
            filter: { assetId: { equalTo: $assetId } }
            orderBy: [AMOUNT_DESC, CREATED_EVENT_ID_ASC]
          ) {
            nodes { amount }
          }
          toReceiver: assetTransactions(
            filter: { assetId: { equalTo: $assetId }, toIdentityId: { equalTo: $receiver } }
          ) {
            totalCount
          }
          transfersOnly: assetTransactions(
            filter: { assetId: { equalTo: $assetId }, amount: { lessThan: $issued } }
          ) {
            totalCount
          }
          internalOnly: assetTransactions(
            filter: { assetId: { equalTo: $assetId }, isInternalTransfer: { equalTo: true } }
          ) {
            totalCount
          }
          perReceiver: assetTransactions(
            filter: { assetId: { equalTo: $assetId }, fromIdentityId: { isNull: false } }
          ) {
            groupedAggregates(groupBy: [TO_IDENTITY_ID]) {
              keys
              sum { amount }
            }
          }
        }`,
        { assetId: uuidToHex(asset.id), receiver: receiver.did, issued: micro(new BigNumber(1000)) }
      );

      expectOrdered(
        byAmount.nodes.map((node) => node.amount),
        'desc'
      );
      expect(byAmount.nodes[0].amount).toBe(micro(new BigNumber(1000)));
      expect(toReceiver.totalCount).toBe(2);
      expect(transfersOnly.totalCount).toBe(3);
      expect(internalOnly.totalCount).toBe(1);
      expect(
        Object.fromEntries(perReceiver.groupedAggregates.map(({ keys, sum }) => [keys[0], sum.amount]))
      ).toEqual({
        [sender.did]: micro(amount),
        [receiver.did]: micro(amount.times(2)),
      });
    });

    it('should record the NFT transfer with its token id', async () => {
      const { assetTransactions } = await subquery<{
        assetTransactions: { nodes: { nftIds: string[]; toIdentityId: string }[] };
      }>(
        `query NftMovements($assetId: String!, $receiver: String!) {
          assetTransactions(
            filter: { assetId: { equalTo: $assetId }, toIdentityId: { equalTo: $receiver } }
          ) {
            nodes { nftIds toIdentityId }
          }
        }`,
        { assetId: uuidToHex(collection.id), receiver: receiver.did }
      );

      expect(assetTransactions.nodes).toEqual([{ nftIds: ['1'], toIdentityId: receiver.did }]);
    });
  });
});

