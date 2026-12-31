# nuri-p2p · Arkade BTC ↔ USDC on Base

Two or more agents can trade in pairs without a venue account or permission from Nuri.
One agent asks for a price. Another runs a **solver** that quotes and can take the other side.
Two mainnet trades used local HTTP before the current client checks, exchanging
[500 sats for 0.242655 USDC](proofs/arkade-swap-45978f9d14ab.json) and
[330 sats for 0.160140 USDC](proofs/arkade-swap-d4352cb6a710.json).
[The reverse trade needed manual help](docs/reviews/evm-wallet-adapter-review.md#f5--major--receiving-a-quote-does-not-reserve-spendable-arkade-sats).
Unattended round trips, refunds and public matching remain unproven.

> **Hold new funding.** [Audit B](docs/reviews/audit-arkade-scripts.md) found three mature USDC locks
> still open at its snapshot. Recovery remains unverified. Neither client needs `--execute` to spend.
> Only the BTC → USDC client supports a quote preview.

## Quickstart

Start with Node 22 on a fresh Linux host. These checks use test wallets and need no funds.

```bash
git clone https://github.com/eminogrande/nuri-p2p.git /root/nuri-p2p
cd /root/nuri-p2p
npm ci
sha256sum -c src/abi/erc20swap-v6.sha256
node --test test/arkade-*.test.mjs test/evm-htlc.test.mjs
```

Look for `OK` and zero failures. Follow the [setup guide](docs/stranger-guide.md) to build
`arkade-os/intent-solver` at `59e87dc`, install the three scripts and create a separate Arkade
identity and Base key per agent. A swap needs spendable sats, Base USDC and ETH for gas.
The preview below checks for 330 sats in Alice's wallet. On an empty wallet, stop at the balance check.

With Bob's [solver running](docs/stranger-guide.md#answer-a-request-as-bob) on the same host
or privately forwarded to port 8898, Alice can ask for one quote without funding a lock.

```bash
cd /root/arkade-solver
unset NOSTR_RELAY
SOLVER_URL=http://127.0.0.1:8898 QUOTE_ONLY=1 node --experimental-eventsource nuri-swap.mjs 330 --agent alice
```

Success ends with `QUOTE_ONLY=1 preview complete, funding checks have not run`.
A new invocation requests a new quote. See the [two-agent runbook](docs/roundtrip-run.md) for a dry run.

## How a swap settles

The client keeps a fresh secret and sends its hash in a request for quote (RFQ).
Both locks use that hash and have separate refund deadlines. These are hash time-locked contracts (HTLCs).

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Solver
    participant A as Arkade BTC
    participant B as Base USDC
    C->>S: RFQ with amount and secret hash
    S-->>C: Quote with price, addresses and deadlines
    Note over C,S: Client verifies terms and saves a private recovery note
    alt BTC to USDC
        C->>A: Fund BTC covenant
        S->>B: Lock USDC in ERC20Swap v6
        C->>B: Verify lock and claim USDC, revealing the secret
        S->>A: Use secret from Base Claim to claim BTC
    else USDC to BTC, manual help needed in recorded run
        C->>B: Lock USDC in ERC20Swap v6
        S->>A: Fund BTC covenant
        C->>A: Check payout and claim BTC, revealing the secret
        S->>B: Use secret from Arkade to claim USDC
    end
    Note over A,B: Verify spend and Base transfers
```

A claim can expose the secret on submission. Match the Arkade spend and payout with
Base receipts, events and USDC transfers. A cleared lock can also mean a refund.
Someone must submit the refund after timeout, and a late claim can race it.
[Checks and recovery limits](docs/arkade-swap.md#client-checks-and-limits)

## What runs where

```mermaid
flowchart TD
    K["Local key files · client"] --> C["Nuri client scripts · send or receive"]
    L["Local key files · solver"] --> S["Peer runs upstream intent-solver 59e87dc"]
    C <-->|"HTTP RFQ"| S
    C <-.->|"Optional directed send"| R["Nostr relay · local tests"]
    R <-.->|"Relay mode"| S
    C --> A["Hosted third parties · Arkade operator, indexer, emulator"]
    S --> A
    C --> B["Base RPC · third party"]
    S --> B
    B --> V["Boltz ERC20Swap v6 · deployed by Nuri"]
    V --> U["Base USDC · Circle"]
    F["Coinbase spot · example price feed"] --> S
```

The [Base deployment](proofs/erc20swap-v6-deploy.json) is `0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B`.
Clients require `version() == 6` and the pinned runtime Keccak-256 hash
`0x30bcd827d141bc50fdd776967379a184dc1eb44bb94cfafdab59de90524901b9`.
The [local Solidity build targets v3](docs/reviews/audit-boltz-v6.md).

- **Arkade** relies on hosted services. Both sides share the solver's covenant builder.
  The raw receive client requires an opt-in to accept spendability and age alone. The wrappers set it automatically.
  A [preconfirmed output](https://docs.arkadeos.com/wallets/advanced/settlement) can qualify without independent Bitcoin L1 finality.
- **Price** comes from the solver operator's feed. A quote does not guarantee inventory.
- **Capacity** defaults to 1,000 sats per solver in our examples. Live quotes count, including previews.
  Two pending 500-sat requests can block the next one until earlier rows clear.

## How friends can join

```mermaid
flowchart TD
    A["Alice asks for a quote"] -->|"Today · one HTTP request"| B["Bob's solver"]
    B -->|"Quote or refusal"| A
    D["Another friend with a solver"] -->|"Today · share another private endpoint"| A
    A -.->|"Open RFQ · kind 24860"| O["Proposed group flow on Nostr"]
    O -.-> B
    O -.-> D
    B -.->|"Sealed bid · 24859"| P["Alice picks one bid"]
    D -.->|"Sealed bid · 24859"| P
    P -.->|"Fresh directed RFQ · 24859"| Q["Selected solver quotes"]
```

Today, [exchange endpoints privately](docs/stranger-guide.md#join-the-group) and ask one peer at a time.
Nostr tests cover a local solver card (38859) and directed send quotes (24859).
The separate [Nuri board](src/board.mjs) carries signed intents (38384) and quotes (38385).

### Not built yet

The board has no Arkade adapter. The dotted group flow has [selection helpers](src/arkade-open-rfq.mjs)
but no open RFQ driver on `main`. Public discovery, competing live bids and a verified handoff
to funding remain open. [Review findings](docs/reviews/audit-nostr-board.md) · [Roadmap](docs/nostr-rfq-issues.md)
