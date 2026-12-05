---
name: fold-sync
description: Reconcile the Fold Money MCP server (bank and card transactions) against the GnuCash sqlite book and add only the missing entries in the book's own style. Use when asked to "update gnucash", "sync fold", reconcile Fold with GnuCash, or compare bank transactions against the ledger.
---

# Fold → GnuCash reconciliation

Everything for this automation lives in **this skill directory** (the directory holding this
`SKILL.md`; pi prints its absolute path when it loads the skill):

| file | role |
|---|---|
| `SKILL.md` | these instructions |
| `foldsync.py` | stdlib-only helper: `bootstrap`, `info`, `show`, `dump`, `diff`, `apply` |
| `fold-sync.config.json` | **personal** mapping, gitignored: book path + Fold accounts + account roles |
| `fold-sync.config.example.json` | committed template for the same file |

The data does **not** live here. The GnuCash book is a separate, book-only repository:

> **Book: `D:/cash/main.gnucash`** (GnuCash 5.x sqlite). That repo holds the book, its
> `main.gnucash.<ts>.log` files, its `main.gnucash.bak-*` backups, and nothing else. Never add
> code, configs, or extra files to it — the book is the only tracked artefact there.

Run the helper from this skill directory (or give absolute paths):

```bash
cd <this skill directory>
uv run --no-project python foldsync.py info
# from anywhere else, pass the script path; it finds its config beside itself:
uv run --no-project python <this skill directory>/foldsync.py info
```
**Always invoke Python through `uv run --no-project python …`** — this applies to every command in
this skill *and* to any ad-hoc Python you write yourself (sqlite pokes, quick JSON summaries, one-off
checks). Never call bare `python`, `python3` or a venv/py launcher directly: on this machine only `uv`
resolves to a known interpreter. `uv` runs the script with any Python 3.9+; it imports only the
standard library, so there is nothing to install. `--config`/`-c` may appear before or after the
subcommand.

On Windows, prefix ad-hoc Python that prints rupee signs (`₹`) with `PYTHONIOENCODING=utf-8` or the
cp1252 console encoding will raise `UnicodeEncodeError` mid-output.

## What the run needs

1. The **`fold` MCP server** connected (`mcp__fold__list_bank_accounts`,
   `mcp__fold__list_transactions`). If it says "needs sign-in": `pi mcp login fold`.
2. The book at the path in `fold-sync.config.json`, and **GnuCash closed** (it locks the sqlite
   file; `apply` refuses to write otherwise).
3. This skill directory with a filled-in `fold-sync.config.json`.
4. `uv` on PATH.

No API keys, no database server, no GnuCash binary needed.

## First run in a fresh session

1. **Read the config** — `fold-sync.config.json` beside this file. Check `info` resolves
   everything:
   ```bash
   uv run --no-project python foldsync.py info
   ```
   Every role must print a GUID and the last line must say `unbalanced transactions: 0`.
2. **No config?** Build one with the user:
   ```bash
   uv run --no-project python foldsync.py bootstrap          # guesses roles from the book
   uv run --no-project python foldsync.py info --tree        # prints every account path
   ```
   Confirm with the user: which GnuCash accounts are the bank accounts and what bank name Fold
   reports for each (`fold_bank_name`), which accounts are the credit-card liabilities, and
   which income/expense accounts hold UPI-lite top-ups, miscellaneous spends, interest,
   cashback, misc receipts, reimbursements and freelance income. Optional `labels` override
   descriptions. Keep the result as `fold-sync.config.json` beside `SKILL.md`; it is gitignored
   by the `.gitignore` in this directory.
3. Confirm the MCP server is connected and GnuCash is not running.

## Workflow

### 1. Map Fold accounts to config roles

```
mcp__fold__list_bank_accounts {}
```
Match each returned account to an `accounts` role using `bank_name` (`fold_bank_name`), plus
`masked_number` / `account_type` as tie-breakers. Keep the `id` — it is the `account_ids` filter.

### 2. Fetch Fold transactions

```
mcp__fold__list_transactions { account_ids: ["<uuid>"], limit: 100, cursor: "<next_cursor?>" }
```
Page until `next_cursor` is null (100 rows per call max). Build the export `foldsync.py` wants:

```js
let rows = [], cursor = null;
do {
  const a = { account_ids: ["<uuid>"], limit: 100 };
  if (cursor) a.cursor = cursor;
  const r = await tools.mcp__fold__list_transactions(a);
  rows = rows.concat(r.structuredContent.transactions.map(t =>
    [t.date, t.type, t.amount, t.merchant_name ?? "", t.category?.name ?? "", (t.narration ?? "")]));
  cursor = r.structuredContent.next_cursor;
} while (cursor);
```
Row shape: `[utc_timestamp, "DEBIT"|"CREDIT", amount, merchant, category, narration]`, `amount`
always a positive magnitude. Write the array to a temp JSON file outside the book repo.

**Coverage limit:** the API returns roughly the 400 most recent rows per account. Newer than
the oldest returned row is verified; anything older is *unverified*, not "missing" — say so
instead of implying the book is wrong.

### 3. Diff

```bash
uv run --no-project python foldsync.py diff --account <role> --fold <export.json> [--since YYYY-MM-DD]
```
Prints JSON with `fold_rows`, `gc_rows`, `matched`, `missing[]`, `gc_only[]`. Matching is on
local date (±1 day for posting lag) and signed amount, using the bank account's `quantity` in
INR. Each `missing` row carries `suggested`: `rule`, `confidence`, `description`, `splits`.

- `confidence: high` — the rules recognised the row unambiguously.
- `confidence: ask` — a guess (card bill, transfer, person credit, payout, generic spend).
  **Ask before inserting**; show the suggestion plus the raw narration.
- `suggested.splits == null` — no counter account could be derived; the user must name one.
- `gc_only` — rows in the book with no Fold counterpart. **Never delete them.** Usually
  hand-typed entries, foreign-currency transfers whose INR leg is a few paise off the bank
  figure, or rows older than the Fold coverage window. Report, don't act.

### 4. Report, then confirm

Table of local date, amount, Fold narration, proposed description and both splits. Insert the
`high`-confidence ones after showing them; stop for input on the `ask` ones. Never silently
categorise a spend.

### 5. Apply

```json
[
  {"date": "YYYY-MM-DD", "description": "…",
   "splits": [["checking", -500.00], ["expense_upi_lite", 500.00]]}
]
```
Splits are `[role or account path, amount]` in book signs: bank account positive = inflow,
negative = outflow, counter split mirrors it, the entry must sum to zero.

```bash
uv run --no-project python foldsync.py apply --spec spec.json --dry-run
uv run --no-project python foldsync.py apply --spec spec.json
```
`apply` refuses unbalanced or single-split entries and refuses while GnuCash runs, copies the
book to `main.gnucash.bak-<timestamp>` **next to the book**, inserts with the house
conventions, and prints a balance check. Then re-run `diff`: only the known sub-paise
conversion diffs should remain.

### 6. Report the result

State exactly which entries were inserted (date, description, both splits), the backup path,
and before/after split counts. Never commit the book repo — the user commits it. Do not write
anything into the book repository.

## House conventions (the script already applies these)

- **Local date, not UTC.** Fold timestamps are UTC; the book posts on the local date
  (`UTC + offset`, default IST `+5:30`). A Fold row late in the UTC day belongs to the *next*
  day in the book.
- `post_date` time is always `10:59:00`; `num` empty; currency `INR`.
- Splits: `value_denom = quantity_denom = 100`, `reconcile_state = 'n'`,
  `reconcile_date = '1970-01-01 00:00:00'`, `memo`/`action` empty, `lot_guid` NULL.
- **Signs:** bank account positive = inflow, negative = outflow; counter split mirrors it;
  every transaction sums to zero.
- **Foreign-currency transfers** (`PayPal`/`Wise`/`Payoneer` payouts): if recorded as USD, the
  split keeps `value` = foreign amount and `quantity` = INR credited. Compare the bank side on
  `quantity`, never `value`; leave a few paise of conversion drift alone unless asked.
- Never edit or delete existing rows during a sync; only insert.

## Style rules for descriptions

Descriptions are either a short plain-language label (recurring items) or the raw bank
narration (one-off payments). Recurring labels live in the config's `labels`; generic defaults:

| Fold signal | rule → description | counter role |
|---|---|---|
| `UPI-LITE … ADD MONEY` debit | `upi_lite` → "UPI Lite Spend" | `expense_upi_lite` |
| small cashback credit | `cashback` → "cashback" | `income_misc` |
| savings cashback/refund credit | `cashback_refund` → "refund" | `income_cashback` |
| `Interest Cr. for …` | `interest` → "interest" | `income_interest` |
| card bill debit (`…CARD@…`) | `cc_bill` → "Credit Card Bill Payment" | *user picks the card* |
| self-transfer credit | `transfer_in` → "to <this role>" | the other bank role |
| self-transfer debit | `transfer_out` → "to <other role>" | the other bank role |
| `NEFT … PAYPAL/WISE/PAYONEER` | `payout` → "Payout to bank - <payer>" | `income_freelance` |
| other UPI debit | `spend` → raw narration (trimmed) | `expense_misc` |
| other credit from a person | `receipt` → "reimbursements from <name>" | `income_reimbursement` |

Learn from the book before assuming: `show --account <role> --limit 20` prints recent entries
with their splits, including how splits, refunds and odd transfers were handled. Prefer reusing
an existing description string over inventing one; extend `labels` in the config instead of
hardcoding new strings in the script.

Out of scope unless asked: card-side spending entries, invoices/receivables, mutual fund and
stock trades, and pre-existing sub-paise conversion differences.

## Recovery

- Every `apply` leaves `main.gnucash.bak-<timestamp>` next to the book.
- The book repo tracks `main.gnucash`, so `git -C D:/cash diff --stat` shows the change and
  `git -C D:/cash checkout -- main.gnucash` restores the last commit.
- If GnuCash was open while writing, close it and re-check `info` for unbalanced transactions
  before doing anything else.
