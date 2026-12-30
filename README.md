# nuri-p2p

A board where peers post intents and other peers fill them. Nobody in the middle.

An intent says what you give and what you want. `settle` names how it settles. Anyone who
understands that method can fill it — no allowlist, no registration, no operator. Today one method
works (two ERC-20 legs on Base, both moved in a single transaction). Bitcoin is the next one, and
adding it does not change the board, the page, or anybody else's client.

## How it works

```mermaid
flowchart LR
    A[Peer A<br/>has 0.002 USDC] -->|1. signs an intent| B[(Public Nostr relays<br/>run by strangers)]
    B -->|2. reads it| C[Peer B<br/>has 0.0008 EURC]
    C -->|3. checks + simulates<br/>free, before any gas| C
    C -->|4. executes| S[Seaport 1.6 on Base<br/>audited, not ours]
    S -->|one transaction<br/>both legs or neither| A
    S -->|one transaction<br/>both legs or neither| C
    N[Nuri] -.->|runs nothing| B
    style S fill:#ddffdd
    style N fill:#ddddff
```

The money never leaves a wallet until both sides move at once. There is no step where funds sit
somewhere waiting — so there is nothing to recover, no escrow, no recovery key.

```mermaid
sequenceDiagram
    participant A as Peer A
    participant R as Public relays
    participant B as Peer B
    participant S as Seaport 1.6
    A->>R: publishes signed intent
    B->>R: fetches intents it can settle
    B->>B: verifies signature, balance,<br/>allowance, simulates fill
    B->>S: fulfillOrder
    S->>A: 0.0008 EURC
    S->>B: 0.002 USDC
    Note over A,B: One transaction. Both legs, or neither.
```

## What happens when things go wrong

```mermaid
flowchart TD
    X[Something goes wrong] --> Q{What happened?}
    Q -->|Maker spent the money| R1[Fill reverts.<br/>Taker loses nothing but a free check.]
    Q -->|Nobody takes the intent| R2[It expires.<br/>Maker's money never moved.]
    Q -->|Relays censor it| R3[Send it as a file instead.<br/>Same format, no relay needed.]
    Q -->|Nuri disappears| R4[Nothing changes.<br/>We run no part of this.]
    Q -->|Our service is down| R5[There is no our service.<br/>See above.]
```

## Try it right now

There is a real, fillable offer on the public board as you read this (it expires 24h after
posting — an empty board is normal, offers only exist while somebody makes one):

- Maker `0x42EA1bd1DdAfd2911095BEe9284A400BE9889318` gives **0.0002 USDC**, wants **0.00018 EURC**
- Intent `0x202c157aeebe1d92fe63f519196613feb342c6895e7dd7f791933e8d0c5646f0`
- Find it: open `index.html`, click “Look for offers” — or ask any relay for kind `38384` with tag `m = seaport-1.6`

Our kind is `38384`, not `38383`: `38383` belongs to NIP-69 (peer-to-peer order events), so
intents posted under it collide with other p2p apps. Intents published before the change sit
under `38383` and are no longer discovered by default.

It is dust on purpose. It proves the loop: sign → publish → discover → check → fill.

## Bitcoin

The Bitcoin half is proven on signet — lock, claim with the secret, and the refund after the
timeout, all as real transactions:

| what | transaction | block |
|---|---|---|
| lock 20000 sats | `0147e2e5b81123e3072844daa38e8d4772861ce5d4f2e36a2245347b6215caf5` | 322193 |
| claim with the secret | `d2503ad9445bc6a1133608e162fc817edad36dfb36c313e761b3499ad999c62f` | 322194 |
| lock again | `e7e2c9aa865405567081c49d9caf2a41148882522a2b32f7af8ae004181fc88f` | 322195 |
| refund after timeout | `83e1836c4a028b853c07cd26dbc5b575dba44184887f9e6d45a592968df6f7da` | 322197 |

Refused along the way, by the network and not by us: a refund before the timeout, and a claim
with the wrong secret.

The claim published the secret on chain — `b7d29d27f54a591308a08378b8736c54bf8213087a70462d36bada920be1c182`,
sitting in the witness for anyone to read. That is the mechanism: the same SHA256 hash locks
`contracts/ERC20Swap.sol` on Base, so revealing the secret to take the Bitcoin also opens the
EVM side. Neither peer can take both.

Proven on mainnet, both halves driven as one swap (`scripts/prove-swap.mjs`): 10,000 sats locked in
a Bitcoin HTLC, 0.05 USDC locked in `ERC20Swap` on Base, maker claimed the USDC revealing the
secret, taker read it and claimed the BTC.

| what | transaction | block |
|---|---|---|
| BTC lock | `de689ec899e760bfb3d5a29092f67b542b12c7ae9f4b9b2d1b5a1eb59f99beda` | 982197 |
| USDC lock (Base) | `0x16a4e7865eaa36cad02c64b9c9f2469c1973cd575e2a8955de7d4e2ab7975699` | 76873221 |
| USDC claim, secret revealed | `0xfdf6534fdd0b98dbc060d3483dc0df0bbef8d0ce91595ae9d76725b9f6725fd3` | 76873278 |
| BTC claim | `742fba8e9c834067105d517361afed5b549c2f4de74a0fd690b144dacb95b222` | 982198 |

Proof: `proofs/swap-6534763c7ae1.json`. `ERC20Swap` (Boltz v2.1.3, unmodified) is deployed on Base at
`0x04A35BFc582e6E1Ecd7388d526f4A9495430Dc14` (block 76400590). The first live attempt failed with
no loss: the deadline math assumed 2 s Base blocks, real is 0.2 s, so the taker's refund window
opened before the maker could claim. Both sides refunded and the fixed run went through.

Reproduce the Bitcoin half alone with `node scripts/prove-btc.mjs` — it costs nothing and broadcasts
nothing until `--execute`.

**Two safety fixes made before mainnet, both load-bearing:** the recovery note now lives in
gitignored `swaps/` instead of committed `proofs/` (a preimage in git is a preimage anyone can
claim with), and a claim spends only the exact outpoint this run funded — an address can be reused
once its script is public, and an output we did not create is not ours to spend.

## The page

Yes — `index.html` is the frontend, one file, no build, no server. Open it from `file://` in any
browser with a wallet. It makes offers, checks other people's offers in plain sentences, and
executes them. It talks to Base and to public relays, never to a server of ours.

## Why not just use CoW

CoW has the better price and the better auction. But its settlement contract is `onlySolver`: a
peer cannot fill a peer's order, and joining the solver set means a pool plus onboarding. NEAR
Intents needs approval and KYC/KYB. Those are venues you send an order *to*.

This is the other thing: peers meeting directly, any taker, no permission. If you want the best
price on an EVM pair, use CoW. If you want two people — or two agents — to trade without asking
anyone, use this.

## The one rule

A settlement method is listed here if and only if **any taker can fill it**. That is what rules
out CoW (`onlySolver`) and NEAR (KYC). Methods register themselves in one file; the board never
parses their terms.

| method | legs | atomic | status |
|---|---|---|---|
| `seaport-1.6` | ERC-20 ↔ ERC-20 on Base | yes, one transaction | works, proven on mainnet |
| `htlc-v1` | Bitcoin / Lightning ↔ EVM | two locks, one secret | readable, `no_adapter_yet` |

## What is proven, and what is not

| claim | evidence |
|---|---|
| a real swap settles | **proven live** — Base mainnet, fill `0xe52248be…fee9476`, block 51271640, status 1. Maker 2000 USDC → 800 EURC, taker 800 EURC → 2000 USDC. Proof: `proofs/fill-30cd40bdde.json` |
| the board carries intents without us | **proven live** — published to three public relays, read back by a fresh client, signature and both legs intact |
| a stranger's client can read them | **proven live** — 20 lines of WebSocket, no code of ours, full understanding |
| the shipped page finds real intents | **proven live** — headless Chrome, real relays, two intents listed |
| a worthless offer costs the taker nothing | **proven live** — refused against Base before any gas |
| our order hash is what Seaport computes | **proven live** — asserted against `getOrderHash` on Base |
| Bitcoin ↔ EVM swap settles | **proven live** — mainnet, 10,000 sats ↔ 0.05 USDC on Base, four transactions above. Proof: `proofs/swap-6534763c7ae1.json` |
| Arkade ↔ EVM swap settles | **proven live** — mainnet, 500 Arkade sats ↔ 0.242655 USDC on Base, by two agents (client + solver, HTTP RFQ, no public discovery). Proof: `proofs/arkade-swap-45978f9d14ab.json` |

Verify the swap yourself:

```sh
cast receipt 0xe52248bee6a4e61f1162469102683a42db42abc9428595ad83379dc13fee9476 status --rpc-url https://base.drpc.org
```

## Layout

```
src/constants.mjs   addresses and values we depend on, all verified on chain
src/offer.mjs       build, sign and verify an offer
src/settle.mjs      the method registry: what settles, and by what rules
src/settle-seaport.mjs   the working method (Base, atomic)
src/settle-htlc.mjs      the Bitcoin method (parses, honestly not executable yet)
src/board.mjs       publish and read intents over Nostr, or as a file
src/fill.mjs        check, simulate and execute a fill
index.html          the whole product for a person, one file, works from file://
test/               99 tests, the live ones read Base for real
scripts/prove.mjs         one real swap, end to end, writes a proof
scripts/prove-board.mjs   publishes an intent to public relays, reads it back
scripts/prove-stale.mjs   the evil twin: proves a dead offer costs the taker nothing
proofs/             signed evidence with transaction and event ids
SCHEMA.md           the intent format, so others can implement it
```

## Run it

```sh
npm install
npm test               # 99 tests, the live ones read Base for real
npm run test:page      # the page in headless Chrome, offline
npm run test:live      # the page against the real public relays
npm run prove:board    # dry; add --publish to post to public relays
```

Open `index.html` in a browser. It works from `file://`, with no server.

`npm test` can never spend money: it holds no key and sends no transaction. Anything that moves
funds needs an explicit `--execute` and keys you supply.
