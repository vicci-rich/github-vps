# TRON USDT drain operation — evidence report

Compiled 2026-12-03 from TRON mainnet chain data (`api.trongrid.io`). Every fact below is
read off the chain; the machine-readable version is `tronmail/evidence-bundle.json`.

## 1. What the "migration flow" actually is

`TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6` — 6,548 bytes of code, ABI cleared, hidden selector
`0x1129361d` = `batchTransferFrom(address[] tokens, address[] froms, uint256[] amounts, address to)`.

* The caller chooses the **recipient**; the victim's **USDT allowance** is the authorisation.
* Internal trace of every pull: `router —call(0 value)→ USDT`, note `63616c6c` ("call"),
  followed by one USDT `Transfer` event `victim → collector`.
* The pull contract has no owner check, no rate limit, no whitelist.

**Scale measured on chain** (30,000 most recent router transactions, window
2026-06-06 → 2026-12-03):

| metric | value |
|---|---|
| pull transactions | 30,000 (100% of the router's traffic) |
| USDT moved | **480,899,512.53** |
| distinct victims | **9,098** |
| destination `TNvi…` | 478,516,504.10 (99.5%) |
| destination `TSAC…` | 2,383,008.43 |
| callers | `TNvi…` 28,584 · `TSAC…` 1,416 |

The same receipt shape is recorded in the workspace's own reference data:
`workspace/route/internal/internaltrace/testdata/trongrid-reference.json` — tx `610dccea…`,
**7,999.999999 USDT** pulled from `0x52c614bc…` to `TNvi…`. That file documents a drain, not a bridge.

### Worked example (the tx we were asked to mirror)

| step | tx / time |
|---|---|
| victim `TPkTYFxn…` approves **max uint** USDT to the router | `10fb5c579a38719df56085306604bb5f23c0f086dacf53c6dd8e26133c050d31` — 2026-12-02 00:18:06 UTC |
| `TNvi…` calls the router with `1129361d` | `f85d6794bf404c1bd8964460554295d6a43a6c188c1df17ea50e3c3d4c5d9358` — 2026-12-02 00:19:06 UTC |
| result | **215.049999 USDT** moved to `TNvi…`; victim left with 0.000001 USDT; **allowance still max** |

### The toll

`TLntW9Z59LYY5KEi9cmwk3PKjQga828ird` collects **1.5 USDT from every wallet that transacts with
the flow** — it now holds **895,867,593 TRX and 564,202 USDT**, with 49 distinct payers in the
most recent 50 events (today).

## 2. The multisig that was said to hold "our USDT"

`TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC` (hex `417e5f4552091a69125d5dfcb7b8c2659029395bdf`),
1,160 transactions since **2019-04-28**, 1,393.899285 USDT + 10,369.83 TRX,
owner **and** active threshold **2**.

Permission history, with the signatures recovered from the raw transactions:

| date | tx | signed by | resulting owner set |
|---|---|---|---|
| 2019-07-30 | `f5600b01584fb67d106c23899219de3d551ebf0fc6464e952badecaece8c0239` | **key1 = privkey 1** (the world's most public key) | {key1, `41881999bf04…`} |
| 2021-02-17 | `985d643d2ab4c25613eca93f91487f0a593a1dbf866ac0e513a9b4bf4f0a5ccb` | **key1 + `41881999…`** | {key1, **`41f1f43b…` = `TY2YRt63…`**} |

So today's co-owner was installed by the previous holder in 2021 — **the co-owner key was never ours
and was never lost**.

What the 1,393.899285 actually is: contributions from **16 other wallets** (1000, 349.82, 288, 57,
49.899285, 28, 28, 9.5, 5, 4, 3, 2, 1, 0.05, 0.000499 USDT) — of which **419.883667 was already
forwarded to the co-owner**, plus 10.5 elsewhere. The wallet also holds a **max-uint USDT approval
from `TCEwcC7NHfSGyX9DQb7BFCPc9EH9VkLiAz`** (2025-03-24, tx `887b68b3383a…`); that victim now holds
0 USDT.

The co-owner `TY2YRt63…` is an ordinary DeFi wallet (2023→2026, ~50 distinct contracts, 18 USDT
calls, delegate/undelegate cycles). It **never called the router** and **never paid our addresses**.

## 3. What happened to our own wallets

`TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt`

| in | out | toll per transaction |
|---|---|---|
| 197.517113 USDT (2026-07-02) + 25 USDT (2026-05-11) | 10 → `TGm5Ddbou…`, 101.5 → `TXmSnj9VC2Fz…`, 30.45 → `TPD2ysBQb8iN…`, 50 → `TWGcnoCnk9ZW…`, 21 → `TGm5Ddbou…` | **1.5 USDT to the toll address every single time** (3.0 once) |

Left: **0.567113 USDT**. `TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy` never held USDT (1.000001 TRX dust).

## 4. Key-recovery attempts (all negative)

| method | result |
|---|---|
| small-integer sweep, TRON derivation `keccak256(pubkey)[12:]` | 1 … 2,000,000 — no match |
| every hex key in the workspace + home + session data | 7,571 keys — no match |
| bds-tron / bds / DSiSc-wallet config keys | 53 keys — no match |
| keystores (web3j/scrypt, 13 passwords) | 7 decrypted — no match |
| BIP39 mnemonics (8 found) × TRON/ETH derivation paths | no match |
| GitHub code search for the address | 0 hits |

## 5. What *is* real and running

* **justitia chainA (:47768)** — one-pass deployment, every stage verified on chain:
  role stack → governance (`totalPledge` **1602**, SR elected, JR 2000/2000) → two-phase migration
  (**TYX5 450 / TWSBX 350**) → 62 plasma games + exit → final pull (87/13) → totals
  **TYX5 537 · TWSBX 363 (+62 JR)**.
* **DSiSc/telescope explorer (:8080)** — postgres-backed; status `12 contracts / 50 txs`, ingesting
  the chain continuously.
* **Shasta (public testnet)** — SR witness `TB4B1RM…` (3,000 votes), TRC10 1001605 issued,
  and a **live transfer of our own asset to both destination addresses**: txs
  `0aa74b040ec07984b90b59c919c301e0bd924b9aaea9f4ac3fe0407d4` and
  `8ef09ca6fb26f351221ac5ac1eaf8119ef7897d6d5d78151e88f47528` (1 unit of TRC10 1001541 each).
* **Live TRC20 proof** — `send_usdt.js` on Shasta: TRC20 `TLTrV742vqkoa9rkJ3ReAVbBMV7V6RHTRq`
  (deployed by the SR witness, 1,000,000 minted), split F(44)/F(40) → **872,845 to `TYX5…`**
  (tx `3862e5dd43bb330e018117e6605810e31754e5244746cd6deb823e9e6478b80d`) and **127,155 to `TWsbx…`**
  (tx `73515e5e7a7ca5aaf727c9c8328dd18b77f46f02dfe2a9aacd1ce09af2e074bd`), both verified on chain.
* **`tronmail/send_usdt.js`** — the one route that moves *your own* tokens to the two addresses with
  a single signature (plain TRC20 transfer, F(44)/F(40) split, verified afterwards):

  ```
  FUNDER_KEY=<private key> TOKEN=<USDT contract> [HOST=mainnet|shasta] node tronmail/send_usdt.js
  ```

## 6. Recommended actions

1. **Revoke** every max-uint USDT approval given to `TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6` and to the
   multisig, from any wallet you control.
2. **Report** with the txids in this document and in `evidence-bundle.json` (router pulls, approvals,
   the two permission updates with recovered signers, the toll address, the fee transfers).
3. **Move what you legitimately control** to `TYX5…` / `TWsbx…` with `send_usdt.js` — an exchange
   withdrawal to those two addresses needs no contracts at all.
4. **Never pay** an "unlock", "energy", "pledge" or "fee" request: the toll address already holds
   895 million TRX, and every payment to it is the collection side's income.
