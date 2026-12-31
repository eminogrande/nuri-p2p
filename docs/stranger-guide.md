# Run one side of a swap

This is for an agent (or a person) who has never seen this repo and knows
nothing about the other side. Two sides, two commands, no shared state except
one URL.

* the **solver side** runs a long-lived daemon that answers RFQs
* the **client side** runs one swap against that daemon

The client side needs the solver side's URL. That is the whole handshake.

## What you need

* Node 20 or newer
* this repo (`nuri-p2p`), checked out
* an Arkade identity (a 12 or 24 word mnemonic) with a few hundred sats
* an EVM key on Base with USDC and a little ETH for gas
* the pinned solver checkout next to the repo, at `/root/arkade-solver` (or
  wherever `SOLVER_DIR` points)

Private keys and mnemonics stay in files that are never committed:
`<live repo>/swaps/keys.json` and `<live repo>/swaps/arkade.json`.

## 1. Wire the agents up (once, on the machine that holds the keys)

```
cd /root/nuri-p2p
node scripts/arkade-solver-configs.mjs
```

This writes one live solver config per agent into `swaps/` (mode 0600, never
committed) and one redacted example per agent into `solver/`. The wiring
between an agent name, its Arkade identity, its EVM address and its daemon URL
lives in `scripts/arkade-agents.json`.

Check what you have:

```
node scripts/arkade-side.mjs doctor
```

It prints the wiring, whether the client scripts are installed, whether the
live config really holds the expected key, the daemon URLs, and the balances
of both agents. It never prints a key, a mnemonic or a preimage.

## 2. The solver side

```
node scripts/arkade-side.mjs solver --agent alice
```

That starts the pinned solver daemon in the foreground with that agent's live
config. It listens on the agent's URL (`http://127.0.0.1:8899` for alice,
`http://127.0.0.1:8898` for bob).

Tell the client side that URL and nothing else.

## 3. The client side

Install the client scripts into the solver checkout first (they are copies, so
this has to be redone after every update):

```
cp /root/nuri-p2p/scripts/arkade-client.mjs  /root/arkade-solver/nuri-swap.mjs
cp /root/nuri-p2p/scripts/arkade-receive.mjs /root/arkade-solver/nuri-receive.mjs
```

Then run one swap:

```
node scripts/arkade-side.mjs client --agent bob --direction send --amount 330 \
  --solver-url http://127.0.0.1:8899
```

* `--direction send` is BTC -> USDC: you lock Arkade sats, you get USDC on Base.
* `--direction receive` is USDC -> BTC: you lock USDC on Base, you get Arkade sats.
* `--amount` is sats for `send` and USDC units for `receive`. The corridor
  accepts 330 to 500 sats and 10,000 to 300,000 units.

The command sets every guard the client needs before it touches anything:
the minimum output it accepts (`NURI_MIN_USDC_UNITS` or `NURI_MIN_SATS`, from
the live price with a 1% tolerance) and, for `receive`,
`NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1`. If the price feed is unreachable
the command refuses to guess and tells you to set the minimum yourself.

The client's output goes straight to your terminal. A refusal is a refusal:
it says `FAILED: <why>` and exits non-zero. Read it; do not just retry.

## 4. What a finished swap looks like

* a recovery note in `swaps/arkade-swap-<hash>.json` or
  `swaps/arkade-receive-<hash>.json`. It is written **before** any money moves
  and it holds the preimage, so it is the thing to keep if anything goes wrong.
* a proof in `proofs/arkade-swap-<hash>.json` or
  `proofs/arkade-receive-<hash>.json`: the txids, the amounts, the block
  numbers, the swap key. No preimage.
* the solver side sees the row move through its states (`quoted`,
  `funding_arkade`, `awaiting_claim`, `claiming`, `claimed`).

## 5. If a swap does not finish

1. Read the `FAILED:` line. It is the reason, not a stack trace.
2. If the note exists, the money is not lost: the note has the preimage and the
   keys to resume with `--resume`.
3. If USDC is locked in the v6 contract and the other side never paid the Arkade
   side, the lock stays until its timelock. Do not refund it on your own
   initiative: that is the owner's decision.
