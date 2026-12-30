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
    Note over A,C: Neither side can take both. Each lock has a refund after a timeout.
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

- **Arkade receive direction (USDC → arkade:BTC): not proven.** The pinned solver refused every
  attempt: it first observed the Base lock about 15 minutes after the quote expired. Nothing was
  lost; each lock is refundable after its timeout. Details: `docs/arkade-swap.md`.
- **The Arkade refund path: never exercised.** The refund window is days.
- **Public discovery for Arkade: not proven.** Both swaps used a local HTTP RFQ — no Nostr card,
  no relay.
- **The nuri board as the front door: not proven.** Every swap was driven by scripts, not discovered
  and filled through the board. The `htlc-v1` board adapter still answers `no_adapter_yet`
  (`src/settle-htlc.mjs`), and there is no Arkade settlement method on the board.

## Run it

```sh
npm install
npm test               # 104 tests, 0 failing; the live ones read Base for real
npm run test:page      # the page in headless Chrome, offline
npm run test:live      # the page against the real public relays
npm run prove:board    # dry; add --publish to post to public relays
```

Open `index.html` in a browser with a wallet: one file, no build, no server, works from `file://`.

`npm test` holds no key and sends no transaction. Anything that moves funds needs an explicit
`--execute` and keys you supply — `node scripts/prove-btc.mjs` broadcasts nothing without it.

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
test/                  104 tests
scripts/prove*.mjs     real swaps end to end, each writes a proof
scripts/arkade-*.mjs   the Arkade client, receive attempt and wallets
scripts/publish-solver-card.mjs  the version-1 card, kind 38859, local relay only
solver/                example config for the pinned intent-solver
contracts/             Boltz ERC20Swap / EtherSwap sources (foundry)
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
- `docs/arkade-swap.md` — the Arkade swap step by step, the solver config, the failed reverse direction.
- `proofs/` — every claim above, with transaction ids.
- Verify any Base transaction yourself: `cast receipt <txid> status --rpc-url https://base.drpc.org`.
