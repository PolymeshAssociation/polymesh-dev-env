import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { BigNumber, Polymesh } from '@polymeshassociation/polymesh-sdk';
import {
  Account,
  ErrorCode,
  MultiSig,
  MultiSigProposal,
  ProposalStatus,
  TransactionStatus,
} from '@polymeshassociation/polymesh-sdk/types';
import assert from 'assert';

import { TestFactory } from '~/helpers';
import { awaitMiddlewareAtLatestBlock, awaitMiddlewareSynced } from '~/util';

let factory: TestFactory;
const handles = ['creator'];

describe('multiSig', () => {
  let sdk: Polymesh;
  let signerOne: Account;
  let signerTwo: Account;
  let multiSig: MultiSig;

  beforeAll(async () => {
    factory = await TestFactory.create({ handles });
    sdk = factory.polymeshSdk;

    // make unattached accounts to serve as the signers
    const mnemonic = LocalSigningManager.generateAccount();

    const signerOneAddr = factory.signingManager.addAccount({
      mnemonic: `${mnemonic}/one`,
    });
    const signerTwoAddr = factory.signingManager.addAccount({
      mnemonic: `${mnemonic}/two`,
    });

    [signerOne, signerTwo] = await Promise.all([
      sdk.accountManagement.getAccount({ address: signerOneAddr }),
      sdk.accountManagement.getAccount({ address: signerTwoAddr }),
    ]);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should create a MultiSig', async () => {
    const createMultiSig = await sdk.accountManagement.createMultiSigAccount({
      signers: [signerOne, signerTwo],
      requiredSignatures: new BigNumber(2),
      permissions: { assets: null, transactions: null, portfolios: null },
    });

    const result = await createMultiSig.run();

    expect(result).toEqual(expect.objectContaining({ address: expect.any(String) }));
  });

  it('should accept becoming the multi sig signers', async () => {
    const [signerOneAuths, signerTwoAuths] = await Promise.all([
      signerOne.authorizations.getReceived(),
      signerTwo.authorizations.getReceived(),
    ]);

    const [signerOneAccept, signerTwoAccept] = await Promise.all([
      signerOneAuths[0].accept({ signingAccount: signerOne }),
      signerTwoAuths[0].accept({ signingAccount: signerTwo }),
    ]);

    await Promise.all([await signerOneAccept.run(), await signerTwoAccept.run()]);
  });

  it('should create and accept a proposal', async () => {
    const createPortfolio = await sdk.identities.createPortfolio(
      {
        name: 'MultiSig Portfolio',
      },
      { signingAccount: signerOne }
    );

    const portfolioProposal = await createPortfolio.runAsProposal();

    expect(createPortfolio.status).toEqual(TransactionStatus.Succeeded);

    const acceptProposal = await portfolioProposal.approve({
      signingAccount: signerTwo,
    });
    expect(acceptProposal.multiSig).toBeNull(); // multiSig should not be set
    await acceptProposal.run();

    expect(acceptProposal.status).toEqual(TransactionStatus.Succeeded);
  });

  it('should be able to fetch the multiSig via signer', async () => {
    const fetchedMultiSig = await signerOne.getMultiSig();

    expect(fetchedMultiSig).toBeDefined();

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    multiSig = fetchedMultiSig!;
  });

  it('should fetch historical proposals from middleware', async () => {
    await awaitMiddlewareAtLatestBlock(sdk);

    const historicalProposals = await multiSig.getHistoricalProposals();

    expect(historicalProposals.data.length).toEqual(1);

    const [executed] = historicalProposals.data;

    expect(executed.status).toEqual(ProposalStatus.Successful);
    expect(executed.txTag).toEqual('portfolio.createPortfolio');
    // the middleware's encoding: an object keyed by argument name, not a JSON string
    expect(executed.args).toEqual({ name: 'MultiSig Portfolio' });
    expect(executed.creator?.address).toEqual(signerOne.address);
    expect(
      executed.votes.map(({ signer }) => ('address' in signer ? signer.address : signer.did)).sort()
    ).toEqual([signerOne.address, signerTwo.address].sort());
    expect(executed.failureReason).toBeNull();
    expect(executed.updatedAt.blockNumber.gte(executed.createdAt.blockNumber)).toBe(true);
  });

  describe('a proposal a change to the MultiSig invalidates', () => {
    let openProposal: MultiSigProposal;

    beforeAll(async () => {
      const createPortfolio = await sdk.identities.createPortfolio(
        { name: 'Invalidated Portfolio' },
        { signingAccount: signerOne }
      );
      openProposal = await createPortfolio.runAsProposal();

      // lowering the signatures required invalidates every open proposal. Without an admin, only
      // the MultiSig itself can change it, so the change is a proposal of its own
      const modify = await multiSig.modify(
        { requiredSignatures: new BigNumber(1) },
        { signingAccount: signerOne }
      );
      const modifyProposal = await modify.runAsProposal();

      const approveModify = await modifyProposal.approve({ signingAccount: signerTwo });
      await approveModify.run();
      assert(approveModify.isSuccess);

      await awaitMiddlewareSynced(approveModify, sdk);
    });

    it('should report it as Invalid', async () => {
      const { status } = await openProposal.details();

      expect(status).toEqual(ProposalStatus.Invalid);
    });

    it('should refuse a vote on it before signing', async () => {
      await expect(openProposal.approve({ signingAccount: signerTwo })).rejects.toMatchObject({
        code: ErrorCode.UnmetPrerequisite,
      });
    });

    it('should filter historical proposals by status', async () => {
      const [invalid, successful, all] = await Promise.all([
        multiSig.getHistoricalProposals({ status: ProposalStatus.Invalid }),
        multiSig.getHistoricalProposals({ status: ProposalStatus.Successful }),
        multiSig.getHistoricalProposals(),
      ]);

      expect(invalid.data).toHaveLength(1);
      expect(invalid.data[0].proposal.id).toEqual(openProposal.id);
      expect(invalid.data[0].args).toEqual({ name: 'Invalidated Portfolio' });
      // the portfolio created at the start and the change to the signatures required
      expect(successful.data).toHaveLength(2);
      // newest first
      expect(all.data.map(({ status }) => status)).toEqual([
        ProposalStatus.Successful,
        ProposalStatus.Invalid,
        ProposalStatus.Successful,
      ]);
      expect(all.data[0].txTag).toEqual('multiSig.changeSigsRequired');
    });
  });
});
