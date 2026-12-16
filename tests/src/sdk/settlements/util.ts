import { BigNumber, Polymesh } from '@polymeshassociation/polymesh-sdk';
import {
  ClaimType,
  ConditionTarget,
  ConditionType,
  DefaultPortfolio,
  FungibleAsset,
  NumberedPortfolio,
  ScopeType,
  VenueType,
} from '@polymeshassociation/polymesh-sdk/types';
import assert from 'assert';

import { sleep } from '~/util';

// Helper function - Assets need compliance requirements configured before they can traded
export const addIsNotBlocked = async (
  asset: FungibleAsset,
  signingAccount?: string
): Promise<unknown> => {
  const tx = await asset.compliance.requirements.add(
    {
      conditions: [
        {
          type: ConditionType.IsAbsent,
          claim: {
            type: ClaimType.Blocked,
            scope: {
              type: ScopeType.Asset,
              value: asset.id,
            },
          },
          target: ConditionTarget.Both,
        },
      ],
    },
    {
      signingAccount,
    }
  );

  return tx.run();
};

/**
 * Waits for an Instruction executed on its last affirmation to reach the receiving Portfolio: the
 * chain runs it in a block after the affirmation
 */
export const awaitSettled = async (
  portfolio: DefaultPortfolio | NumberedPortfolio,
  asset: FungibleAsset,
  expectedTotal: BigNumber,
  retries = 20
): Promise<void> => {
  for (let i = 0; i < retries; i++) {
    const [balance] = await portfolio.getAssetBalances({ assets: [asset] });

    if (balance?.total.eq(expectedTotal)) {
      return;
    }

    await sleep(3000);
  }

  throw new Error(`the Instruction did not bring the balance of ${asset.id} to ${expectedTotal}`);
};

/**
 * Moves an amount of an Asset from the signing Identity's Portfolio to another Identity's, through
 * an Instruction that settles on the receiver's affirmation (given only if the chain needs it), and
 * waits for it to arrive. Unlike an
 * Instruction with an end block, it settles within a few blocks
 *
 * @note the receiving Portfolio must hold none of the Asset beforehand
 */
export const transferOnAffirmation = async (
  sdk: Polymesh,
  args: {
    asset: FungibleAsset;
    amount: BigNumber;
    from: DefaultPortfolio | NumberedPortfolio;
    to: DefaultPortfolio | NumberedPortfolio;
    receiverAddress: string;
  }
): Promise<void> => {
  const { asset, amount, from, to, receiverAddress } = args;

  const venueTx = await sdk.settlements.createVenue({
    description: 'Settles on affirmation',
    type: VenueType.Exchange,
  });
  const venue = await venueTx.run();
  assert(venueTx.isSuccess);

  const addInstructionTx = await venue.addInstruction({ legs: [{ from, to, amount, asset }] });
  const instruction = await addInstructionTx.run();
  assert(addInstructionTx.isSuccess);

  // the chain affirms for a receiver that needs no affirmation of its own, and then executes the
  // Instruction as soon as it is added, purging it
  if (await instruction.isPending()) {
    const affirmTx = await instruction.affirm({}, { signingAccount: receiverAddress });
    await affirmTx.run();
    assert(affirmTx.isSuccess);
  }

  await awaitSettled(to, asset, amount);
};
