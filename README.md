# nuri-p2p

A Nostr board for peer-to-peer intents. An intent says what you give and what you want, and it is
signed. `settle` names the settlement method. Anyone who understands that method can fill it —
no operator, no allowlist, no registration. The board never parses a method's terms.

## The whole picture

```mermaid
flowchart LR
    A[Peer A<br/>signs an intent] -->|publishes| R[(Public Nostr relays<br/>run by strangers)]
    R -->|reads, checks, simulates<br/>free, before any gas| B[Peer B<br/>any taker]
    B -->|fills| M{Settlement method<br/>named by the intent}
    M -->|seaport-1.6| S[Seaport 1.6 on Base<br/>one transaction, both legs]
    M -->|htlc-v1| H[Bitcoin HTLC + ERC20Swap<br/>two locks, one secret]
    M -->|Arkade RFQ| K[Arkade covenant + ERC20Swap<br/>two locks, one secret]
    S --> C[(The chain<br/>both sides move)]
    H --> C
    K --> C
    N[Nuri] -.->|runs nothing| R
```

## A hash-locked swap

This is the mechanism behind the Bitcoin and Arkade proofs below. A Seaport swap is simpler: one
transaction moves both legs, or neither.

```mermaid
sequenceDiagram
    participant A as Maker (has BTC)
    participant B as Taker (has USDC)
    participant C as Bitcoin + Base
    A->>C: locks BTC in an HTLC, sha256(secret)
    B->>C: locks USDC in ERC20Swap, same hash
    A->>C: claims the USDC, reveals the secret
    B->>C: reads the secret, claims the BTC
    Note over A,C: Refunds require action after the timeout. A late claim may race a refund.
```

## What works

Proven on mainnet, dust amounts on purpose:

- **ERC20 ↔ ERC20 on Base, via Seaport 1.6.** 0.002 USDC ↔ 0.0008 EURC, one transaction, both legs
  moved. Fill `0xe52248bee6a4e61f1162469102683a42db42abc9428595ad83379dc13fee9476`, block
  51271640, status 1. Proof: `proofs/fill-30cd40bdde.json`.
- **BTC ↔ USDC on Bitcoin + Base.** 10,000 sats in a Bitcoin HTLC ↔ 0.05 USDC in Boltz
  `ERC20Swap`. BTC lock `de689ec8…9beda`, USDC lock `0x16a4e786…75699`, USDC claim with the secret
  revealed `0xfdf6534f…25fd3`, BTC claim `742fba8e…5b222`. Proof: `proofs/swap-6534763c7ae1.json`
  (contract v2.1.3 at `0x04A35BFc…Dc14`, unmodified).
- **Arkade → USDC on Base, twice**, each by two agents (client + solver, HTTP RFQ): 500 sats ↔
  0.242655 USDC and 330 sats ↔ 0.160140 USDC. Proofs: `proofs/arkade-swap-45978f9d14ab.json`
  (Base claim `0x2d04f7cf…36398`, Arkade claim `f791bdee…135fc`) and
  `proofs/arkade-swap-d4352cb6a710.json` (Base claim `0x1b520678…a203a8`).
- **Contract for the Arkade swaps:** Boltz `ERC20Swap` **v6**, unmodified, deployed by us on Base at
  **`0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B`**. Proof: `proofs/erc20swap-v6-deploy.json`.

Proven on signet: Bitcoin HTLC lock, claim with the secret, and refund after the timeout.
Early refunds and wrong-secret claims are refused by the network. Proof: `proofs/btc-signet-htlc.json`.

## What does not work

- **Hold new Arkade funding.** [Audit B](docs/reviews/audit-arkade-scripts.md) found three mature
  USDC locks at its snapshot. Recovery remains outstanding. The [wallet review](docs/reviews/evm-wallet-adapter-review.md)
  records a reverse swap with manual intervention. Autonomous receive and refunds remain unverified.
- **Arkade receive is off by default. The opt-in deviates from requirement 6.** Only
  `NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1` accepts indexer-reported spendability and age
  without independent Bitcoin or L1 confirmation depth. A preconfirmed payout can qualify.
  The client checks the exact covenant, unspent and unswept state, spend references, amount,
  outpoint and age again before claiming. Owner acceptance of this deviation is pending.
- **Arkade funding checks** require a complete quote, a local output floor, the verified
  Base v6 deployment and an absent lock at both the recent probe and latest for the exact
  swap key. The clients check raw RPC nonces and reject rounded quote or payout numbers.
  Disclosure requires fresh positive lock evidence at both heights. The minimum refund separation
  is enforced exactly at funding and disclosure. An explicit `NURI_ORDER_MARGIN_SECONDS`
  always takes precedence. With a 7,200 s Base solver margin, **send guarantees at least
  7,192 s** under the stated clock bounds. Its default subtracts eight whole seconds to
  cover up to 6.25 s of extra block time from a five-second-old tip plus one second of
  quote rounding. Receive subtracts only the rounding second, giving **7,199 s**. A higher
  minimum than the quote can supply blocks funding. A tip older than five seconds stops
  either client, including before disclosure.
  [Setup, limits and review commands](docs/arkade-swap.md#client-checks-and-limits).
- **Public discovery for Arkade: not proven.** Both swaps used a local HTTP RFQ — no Nostr card,
  no relay.
- **The nuri board as the front door: not proven.** Every swap was driven by scripts, not discovered
  and filled through the board. The `htlc-v1` board adapter still answers `no_adapter_yet`
  (`src/settle-htlc.mjs`), and there is no Arkade settlement method on the board.

## Round trips between two agents

Two agents, each with its own Arkade identity, its own EVM key and its own
solver daemon, swapping Arkade BTC for USDC on Base and back, with each agent
acting as the RFQ client and as the solver.

**State: prepared, not run.** The fix round (PR #13) rewrote both client scripts
with pre-funding and pre-disclosure guards. The round-trip driver is ready for
those clients; running rounds against the older installed clients would burn
float that the fixed clients need, so the run waits for the reviewer's install.

- `docs/roundtrip-run.md` — the float arithmetic, the plan, the risks, and the
  exact install and run procedure.
- `docs/stranger-guide.md` — how to run one side of a swap with no knowledge of
  the other side.
- `scripts/arkade-float-plan.mjs` — the arithmetic, read only. It prints the
  float, what each round costs, how many rounds the float supports with no
  top-up, and the minimum top-up for the requested number of rounds.
- `scripts/arkade-roundtrip.mjs` — the driver: an explicit plan, a float gate
  before anything is signed, the fixed clients' guards set explicitly, the
  quote and its margins recorded per round, refusals reported verbatim, and a
  stop on the first failure or on a stranded lock.
- `scripts/arkade-side.mjs` — one CLI entry for either side: `doctor`, `solver`
  and `client`.

The plan is float-balanced: a four round cycle that returns every balance to
where it started, so ten rounds do not drain either side. On the float as it is
now, ten rounds need no top-up at all.

## Run it

```sh
npm install
npm test               # includes read-only Base checks
npm run test:page      # the page in headless Chrome, offline
npm run test:live      # the page against the real public relays
npm run prove:board    # dry; add --publish to post to public relays
```

Open `index.html` in a browser with a wallet: one file, no build, no server, works from `file://`.

`npm test` uses test identities and sends no transactions. **The Arkade clients can spend without
`--execute`.** The send script supports `QUOTE_ONLY=1`. Keep both clients off live funds pending recovery.

**Secrets live in `swaps/` (gitignored).** Never put preimages, private keys or tokens in any
committed file: a preimage in git is a preimage anyone can claim with. Files in `proofs/` carry
transaction ids, never secrets.

## Layout

```
src/offer.mjs          build, sign and verify an intent
src/board.mjs          publish and read intents over Nostr, or as a file
src/settle.mjs         the method registry: what settles, and by what rules
src/settle-seaport.mjs the Seaport method (Base, one transaction)
src/settle-htlc.mjs    the Bitcoin method (parses; board adapter not wired)
src/btc.mjs            the Bitcoin half: HTLC lock, claim, refund
src/evm-htlc.mjs       the EVM half: Boltz ERC20Swap, same secret
src/quote.mjs          a taker's signed answer to one intent
src/fill.mjs           check, simulate and execute a fill
src/constants.mjs      addresses and values we depend on, verified on chain
index.html             the whole product for a person, one file
test/                  Node and Forge tests
scripts/prove*.mjs     real swaps end to end, each writes a proof
scripts/arkade-*.mjs   the Arkade client, receive attempt and wallets
scripts/arkade-side.mjs        one CLI entry for either side of a swap
scripts/arkade-roundtrip.mjs   the two agent round trip driver
scripts/arkade-float-plan.mjs  the float arithmetic for the round trips
>>>>>>> 4d96fb4 (Round trips: float-balanced plan, driver, side entry and guide (no rounds run))
scripts/publish-solver-card.mjs  the version-1 card, kind 38859, local relay only
solver/                example config for the pinned intent-solver
contracts/             Boltz v3 ERC20Swap / EtherSwap sources (Foundry)
proofs/                evidence with transaction and event ids
swaps/                 gitignored recovery notes — secrets live here
```

## The board format

One JSON object: `give` and `want` (CAIP-2 chain ids, so a leg can be Bitcoin or an EVM chain),
`settle`, `expiry`, plus `terms` and `proof` that only the method parses. Intents are Nostr kind
`38384` — `38383` is NIP-69 and collides with other p2p apps — tagged `m = <method>`; quotes are
kind `38385`. Full format and the refusal rules: `SCHEMA.md`.

## Why not just use CoW

CoW has the better price and the better auction, but its settlement contract is `onlySolver`: a
peer cannot fill a peer's order. NEAR Intents needs approval and KYC/KYB. Those are venues you send
an order *to*. This is the other thing: peers meeting directly, any taker, no permission. If you
want the best price on an EVM pair, use CoW. If you want two people — or two agents — to trade
without asking anyone, use this.

## Pointers

- `SCHEMA.md` — the intent format, so others can implement it.
- `docs/arkade-swap.md` — the Arkade swap step by step, client checks and recovery limits.
- `proofs/` — every claim above, with transaction ids.
- Verify any Base transaction yourself: `cast receipt <txid> status --rpc-url https://base.drpc.org`.
