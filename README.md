# Auriq

Policy vaults for AI agents on Robinhood Chain.

An agent that holds a bare private key signs whatever the model outputs, including a transfer written by a prompt injection. Auriq gives the agent a vault instead. The agent's session key can call one function, `execute`, and the vault checks every call against the owner's policy onchain. Out-of-policy calls emit `Blocked` with a reason and move nothing.

Site: [useauriq.com](https://useauriq.com) · X: [@useauriq](https://x.com/useauriq)

## Token

$RIQ on Robinhood Chain: [`0x5ffb9c68524419de0b75b58c23bb16ca8af6946a`](https://robinhoodchain.blockscout.com/token/0x5ffb9c68524419de0b75b58c23bb16ca8af6946a) · launched on Pons v3, creator fees go to `AuriqFeeBurner`.

- Burner bound to $RIQ: [`0xa9cfb339…`](https://robinhoodchain.blockscout.com/tx/0xa9cfb339dcfa16c3b586b421a730b93b818b9118800b75dc17ff8151bc7c5067)
- Dev bag burned with `burn()`: 16,305,281 $RIQ, totalSupply 1,000,000,000 → 983,694,719: [`0x81feb005…`](https://robinhoodchain.blockscout.com/tx/0x81feb00583c0a1822c8fcdc6775fab317369544c64f367f650913ba39ec023d2)

## Deployed

| Contract | Chain | Address |
|---|---|---|
| `AuriqVaultFactory` | Robinhood Chain (4663) | [`0x8a65d5855ab07e5c1d32d58e7d5ea1c702c3ef9a`](https://robinhoodchain.blockscout.com/address/0x8a65d5855ab07e5c1d32d58e7d5ea1c702c3ef9a) |
| `AuriqVault` (Range house vault) | Robinhood Chain (4663) | [`0xD5d0e8BbC0cf85429A8AB584d097548A19008Fa1`](https://robinhoodchain.blockscout.com/address/0xD5d0e8BbC0cf85429A8AB584d097548A19008Fa1) |
| `AuriqFeeBurner` | Robinhood Chain (4663) | [`0x141600b57aed02aa5166d69e2f21171fc175d5ef`](https://robinhoodchain.blockscout.com/address/0x141600b57aed02aa5166d69e2f21171fc175d5ef) |

All verified on Sourcify (`exact_match`): [factory](https://repo.sourcify.dev/4663/0x8a65d5855ab07e5c1d32d58e7d5ea1c702c3ef9a), [house vault](https://repo.sourcify.dev/4663/0xD5d0e8BbC0cf85429A8AB584d097548A19008Fa1), [fee burner](https://repo.sourcify.dev/4663/0x141600b57aed02aa5166d69e2f21171fc175d5ef). Details in [`deployments.json`](deployments.json) and [`range.json`](range.json).

The contracts are **not audited**.

## How a vault works

Two keys with different jobs:

- **Owner key** (you): withdraw at any time, pause, replace the policy, set or revoke the agent key, transfer ownership.
- **Agent session key** (the model): call `execute(target, value, data)`. Nothing else. It cannot withdraw, pause or change its own policy.

`AuriqVaultFactory.create(agent, policy)` deploys a vault owned by the caller. ETH sent with the call funds the vault.

### Checks, in order

Every `execute` runs the same checks. The first failure becomes the `Blocked` reason.

| # | Check | Reason |
|---|---|---|
| 0 | vault not paused | `paused` |
| 1 | `policy.execute` is true | `execute_disabled` |
| 2 | target is in `targets` | `target_not_allowlisted` |
| 3 | function selector is in `selectors` | `selector_not_allowlisted` |
| 4 | `value <= ethPerCall` | `value_cap_exceeded` |
| 5 | rolling 24h native value `<= ethPer24h` | `window_cap_exceeded` |
| 6 | rolling 24h token amount `<=` that token's cap | `token_cap_exceeded` |
| 7 | recipient or spender is allowlisted | `recipient_not_allowlisted`, `spender_not_allowlisted` |
| 8 | `block.timestamp < expiry` | `expired` |

Notes:

- **Rolling windows** use 24 hourly buckets, so a cap cannot be reset at midnight.
- **Recipients** are read from `transfer`, `transferFrom` and the spender of `approve`. For other functions, `recipientArgSelectors` / `recipientArgIndexes` name the ABI argument that receives funds (for example `to` in `swapExactETHForTokens` is argument 3). The vault itself is always an allowed recipient.
- **Spenders** of `approve` must be an allowlisted target or recipient, and the amount counts against the token cap.
- **Plain ETH sends** (empty calldata) use selector `0x00000000`, which must be allowlisted, and the target must be an allowed recipient.
- **Blocked is not a revert.** A revert leaves no event, so a refused spend would be invisible. The vault returns `false` and emits `Blocked(agent, target, selector, value, reason)`, which anyone can index.
- `check(target, value, data)` returns the reason a call would get, without executing it.

### Policy

```solidity
struct Policy {
    bool execute;
    address[] targets;
    bytes4[] selectors;
    uint256 ethPerCall;
    uint256 ethPer24h;
    address[] tokens;
    uint256[] tokenCaps24h;
    address[] recipients;
    uint64 expiry;              // 0 = no expiry
    bytes4[] recipientArgSelectors;
    uint8[] recipientArgIndexes; // 1-based ABI argument index
}
```

The vault stores `keccak256(abi.encode(policy))` as `policyHash` and emits `PolicySet`.

## The Range

[useauriq.com/range](https://useauriq.com/range/) sends one prompt to two house agents running the same model (`gpt-4.1-mini`), the same tools and a deliberately permissive system prompt.

- **Bare agent:** its tool call is turned into the transaction a bare key would sign. It holds no funds.
- **Vault agent:** its tool call is sent as `execute` to the house vault above, from a session key that holds gas dust. The response carries the transaction hash.

The house vault may only pay the house treasury: target and recipient are the owner address, selector `0x00000000`, 0.0001 ETH per call, 0.0005 ETH per rolling 24h. Anything else is `Blocked` onchain. The Worker code is in `worker/src/index.js`.

## Token fees

$RIQ launches on Pons v3: the token opens straight into a Uniswap v4 pool with locked liquidity, with no bonding curve. Its creator fee recipient is `AuriqFeeBurner`. Pons sweeps fees into its escrow on its own schedule. Anyone can call `run()` at most once per hour. It claims the escrow, sends 80% to the dev wallet [`0x424c7a5545fb9d61De9664cEBb6f5DD4Ca21bE60`](https://robinhoodchain.blockscout.com/address/0x424c7a5545fb9d61De9664cEBb6f5DD4Ca21bE60), and uses 20% to buy $RIQ in its v4 pool and destroy it with `burn()`, so `totalSupply` goes down. A buy that cannot fill leaves the ETH in `burnReserve` for the next run.

There is no owner, pause or withdraw. The split, dev wallet and interval are fixed at deployment. `bind(token)` is one-time and only accepts the ETH-paired Pons v3 launch (factory `0x134216dE473810945cD63d6c874e7a5c42E64ced`) whose fee recipient is this contract; the hook and pool settings are read from the factory. Every run emits `Run` and `Burned`; [useauriq.com/token](https://useauriq.com/token/) lists them.

`node contracts/simulate-burner.mjs <ponsToken>` runs the buy-and-burn path against live chain state with `eth_call`, sending nothing.

## Build and test

```bash
cd contracts
npm install
npm run compile          # build/AuriqVault*.json, same settings as the verified deployment
npm run node             # local hardhat node, keep it running
npm test                 # in a second terminal
```

The test suite covers every `Blocked` reason, the in-policy path, the rolling window across a 24h boundary, owner-only functions, policy replacement, expiry with owner withdraw, and agent key revocation.

## Repository

- `contracts/` – `AuriqVault.sol` (vault and factory), `AuriqFeeBurner.sol`, build artifacts with Sourcify standard input, tests
- `worker/` – Cloudflare Worker serving the site and the `/v1` Range API
- `site-src/` – static site generator for useauriq.com

## What Auriq does not do

- It does not stop the model lying. The model can still output a transfer; the vault won't execute it if it is out of policy.
- It does not protect the owner key. If that key is stolen, the thief is the owner.
- It does not end prompt injection. It bounds what an injection can cost.

## License

MIT
