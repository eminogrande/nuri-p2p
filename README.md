# nuri-p2p · Arkade BTC ↔ USDC on Base

Two or more agents can trade in pairs without a venue account or permission from Nuri.
One agent can [ask the group](docs/open-rfq.md) or request a direct quote.
A **solver** can answer either request and take the other side.
The [third solver walkthrough](docs/stranger-guide.md#join-as-a-new-solver-on-an-existing-host)
starts with empty wallets. [Carol's two mainnet swaps](proofs/roundtrip-open-carol-summary.json)
settled on a private relay. Alice sold 330 sats for 163,694 USDC units and Bob
bought 334 sats for 166,131 units. Both Base locks cleared by claim.
In that run only the [signed card](proofs/card-35b22b7191d4a0749071a569a96f8c9dd8a69370bc6b15b8e3ce58f7345da1bb.json)
went to a public relay.

In [one open-request mainnet run](proofs/roundtrip-open-summary.json), Alice selected
Bob on a local relay in both directions. Both swaps settled and both Base locks cleared.
Alice and Bob completed [five unattended mainnet swaps](https://github.com/eminogrande/nuri-p2p/pull/17)
in both directions with the current clients and local HTTP. All five Base locks cleared.
The [direct run history](docs/roundtrip-run.md#mainnet-evidence) also covers three
older refunds and the recovery of round 8.

In the [concurrent runs](docs/open-rfq.md#two-requests-at-once), two 330-sat requests
settled together on loopback, then two more on `nos.lol`. Alice and Bob each
answered while requesting. A silent request cost nothing. These tests used
known peers on one host. Independent discovery and operation at scale remain unproven.

> **Keep live use to small, private tests.** Receive requires an explicit
> [Bitcoin confirmation policy](docs/arkade-swap.md#client-checks-and-limits).
> The pinned solver pays offchain. [None of eight payouts](docs/arkade-swap.md#what-happened-to-the-eight-payouts)
> gained Bitcoin depth. Skip receive if you cannot waive Bitcoin settlement.
> Use `--open` alone to check an executable quote without funding. Direct commands can spend immediately.

| Round and proof | Client → solver | Client gives | Client receives |
|---|---|---|---|
| [1 · send](https://github.com/eminogrande/nuri-p2p/blob/1416eb23ce0a60ba5154ac3161a4c4091133ee7d/proofs/arkade-swap-d3bcb19e3c62.json) | Alice → Bob | 330 sats | 0.162178 USDC |
| [2 · receive](https://github.com/eminogrande/nuri-p2p/blob/1416eb23ce0a60ba5154ac3161a4c4091133ee7d/proofs/arkade-receive-ab3e279c30d1.json) | Bob → Alice | 0.162046 USDC | 330 sats |
| [3 · send](https://github.com/eminogrande/nuri-p2p/blob/1416eb23ce0a60ba5154ac3161a4c4091133ee7d/proofs/arkade-swap-7c7f2f1c23eb.json) | Bob → Alice | 330 sats | 0.162085 USDC |
| [4 · receive](https://github.com/eminogrande/nuri-p2p/blob/1416eb23ce0a60ba5154ac3161a4c4091133ee7d/proofs/arkade-receive-7750410cbf07.json) | Alice → Bob | 0.162278 USDC | 330 sats |
| [5 · send](https://github.com/eminogrande/nuri-p2p/blob/1416eb23ce0a60ba5154ac3161a4c4091133ee7d/proofs/arkade-swap-40ec9ce180eb.json) | Alice → Bob | 330 sats | 0.162147 USDC |

## Quickstart

**Joining as a solver with fresh keys?** Start with [Carol's setup](docs/stranger-guide.md#join-as-a-new-solver-on-an-existing-host)
and [measured funding](docs/stranger-guide.md#fund-the-solver-and-publish-its-card).
The following two-agent setup assumes the original checkout paths are free.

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
A new invocation requests a new quote.

With both agents set up on one host, rehearse a full cycle. The driver alternates
directions and rotates the client role so both agents trade both ways. Save previous
round records first. A failed dry run can overwrite them. This rehearsal models
the pinned solver's preconfirmed payouts. The waiver applies to this dry run only.

```bash
cd /root/nuri-p2p
AGENTS_FILE="$PWD/swaps/agents.json" NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1 \
  DRY_RUN=1 START_ROUND=1 ROUNDS=4 node scripts/arkade-roundtrip.mjs
```

Look for four `(dry run)` lines. Insufficient balances stop the plan. Follow the
[two-agent runbook](docs/roundtrip-run.md#run-one-live-round-at-a-time) for live rounds and verification.

## How a swap settles

The client keeps a fresh secret and sends its hash in a request for quote (RFQ).
Both locks use that hash and have separate refund deadlines. These are hash time-locked contracts (HTLCs).

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Solver
    participant A as Arkade BTC
    participant B as Base USDC
    Note over C,S: The driver runs one RFQ per round
    C->>S: RFQ with amount and secret hash
    S-->>C: Quote with price, addresses and deadlines
    Note over C,S: Client verifies terms and saves a private recovery note
    alt BTC to USDC · Alice in round 1, Bob in round 3
        C->>A: Fund BTC covenant
        S->>B: Lock USDC in ERC20Swap v6
        C->>B: Verify lock and claim USDC, revealing the secret
        S->>A: Use secret from Base Claim to claim BTC
    else USDC to BTC · Bob in round 2, Alice in round 4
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
  For batch-funded payouts receive checks [Bitcoin depth](docs/arkade-swap.md#bitcoin-depth-on-receive).
  Direct and open receive both require explicit consent to accept a
  [preconfirmed output](https://docs.arkadeos.com/wallets/advanced/settlement) without Bitcoin finality.
- **Price** comes from the solver operator's feed. A quote does not guarantee inventory.
- **Capacity** is 1,000 sats per solver (`maxExposedSats` in the examples). Three open
  330-sat directed quotes can tie up 990 sats for about 15 minutes. The
  [pinned EVM solver](docs/open-rfq.md#sizing-a-busy-solver) released each
  swap’s capacity at `claimed`. A full solver may return HTTP 422
  `exposure_cap`. The clients accept only complete 200/201 replies. `invalid quote response`
  usually means a refusal before spending. [Wait for expiry or adjust the test host's cap](docs/stranger-guide.md#when-the-solver-is-at-capacity).

## How friends can join

```mermaid
flowchart TD
    A["Alice asks for a quote"] -->|"Direct HTTP request"| B["Bob's solver"]
    B -->|"Quote or refusal"| A
    D["Another friend with a solver"] -->|"Optional private endpoint"| A
    A -.->|"Open RFQ · kind 24860"| O["Shared Nostr relay"]
    O -.-> B
    O -.-> D
    B -.->|"Sealed bid · 24859"| P["Alice picks one bid"]
    D -.->|"Sealed bid · 24859"| P
    P -.->|"Fresh directed RFQ · 24859"| Q["Selected solver quotes"]
```

[Open requests](docs/open-rfq.md) collect signed bids and select the best eligible price.
The winning solver must honor or improve the bid in its directed quote. Both directions
use the same deployment, price, deadline and disclosure checks as direct settlement.
A signed solver card (38859) advertises a market. A card alone cannot prove a solver is online.

The separate [Nuri board](src/board.mjs) carries signed intents (38384) and quotes (38385).
It has no Arkade adapter. [Review findings](docs/reviews/audit-nostr-board.md) · [Roadmap](docs/nostr-rfq-issues.md)
