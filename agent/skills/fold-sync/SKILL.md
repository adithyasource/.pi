---
name: fold-sync
description: Reconcile the Fold Money MCP server (bank and card transactions) against the GnuCash sqlite book and add only the missing entries in the book's own style. Use when asked to "update gnucash", "bring my gnucash up to date", "sync fold", reconcile Fold with GnuCash, or compare bank transactions against the ledger.
---

# Fold → GnuCash reconciliation

Everything for this automation lives in **this skill directory** (the directory holding this
`SKILL.md`; pi prints its absolute path when it loads the skill):

| file | role |
|---|---|
| `SKILL.md` | these instructions **and** the committed config template below |
| `foldsync.py` | stdlib-only helper: `bootstrap`, `info`, `show`, `dump`, `diff`, `apply` |

## Config

> **Never edit `SKILL.md` — not the config block, not anything else.** The user has said this
explicitly (it was touched once, unasked, and reverted). This file is committed as-is; the block it
carries is a **neutral template** with placeholders like `Assets/Banks/<bank>`, and it stays that
way. Do not "resolve" the template in place, do not write labels or account names into it, do not
add files to this directory either.

The mapping — book path, Fold accounts, account roles, label overrides — is resolved at **run time**
into a throwaway JSON file **outside the book repo and outside this skill directory** (temp dir is
fine), then passed to every call:

```bash
uv run --no-project python <this skill dir>/foldsync.py info --config <resolved>.json
uv run --no-project python <this skill dir>/foldsync.py diff --config <resolved>.json --account checking --fold <export>.json
```

`--config`/`-c` takes either a plain JSON file with the same object the block holds, or another
`.md` carrying a `json fold-sync-config` fence; it may appear before or after the subcommand. Use an
absolute `book` path in it (a relative one resolves against the config file's own directory).
The `bootstrap` output is a starting point for that temp file — do not paste it back into `SKILL.md`.

There are **two bank accounts** to keep in sync (`checking`, `savings`) — one at each of the two
banks Fold reports, and both present in the book. Don't assume which; discover them by matching bank
names between `mcp__fold__list_bank_accounts` and `foldsync.py info --tree`.

The data does **not** live here. The book sits in its own book-only git repo, by default:

| OS | book path |
|---|---|
| Windows | `D:/cash/main.gnucash` |
| macOS | `~/Documents/cash/main.gnucash` |

`book` is the authority — if the config in use disagrees with the table above, the config wins. Never
write anything into the book repo, not even a config file.

> That repo holds the book (GnuCash 5.x sqlite) and, beside it, its `main.gnucash.<ts>.log` files and
> `main.gnucash.bak-*` backups — nothing else. Never add code, configs, or extra files to it; the book
> is the only tracked artefact there.

Run the helper from this skill directory (or give absolute paths), always with `--config`:

```bash
cd <this skill directory>
uv run --no-project python foldsync.py info --config <resolved>.json
# from anywhere else, pass the script path too:
uv run --no-project python <this skill directory>/foldsync.py info --config <resolved>.json
```
**Every Python command here (and any ad-hoc Python you write) runs as `uv run --no-project python …`**
— never bare `python`/`python3`. Standard library only, nothing to install. `--config`/`-c` may appear
before or after the subcommand.

On Windows, prefix ad-hoc Python that prints rupee signs (`₹`) with `PYTHONIOENCODING=utf-8` or the
cp1252 console encoding raises `UnicodeEncodeError`.

## What the run needs

1. The **`fold` MCP server** connected (`mcp__fold__list_bank_accounts`,
   `mcp__fold__list_transactions`). If it says "needs sign-in": `pi mcp login fold`.
2. The book at the path in the config block, and **GnuCash closed** (it locks the sqlite
   file; `apply` refuses to write otherwise).
3. `uv` on PATH.

No API keys, no database server, no GnuCash binary needed.

## First run in a fresh session

1. **The committed block is a template — it will not resolve.** Check:
   ```bash
   uv run --no-project python foldsync.py info
   ```
   Placeholders print `MISSING`. That is expected; do **not** fix it by editing `SKILL.md`. Resolve it
   into a temp JSON file (step 2) and always pass `--config`.
2. **Resolve the mapping into a temp JSON file.** `bootstrap` prints a starter object with roles
   guessed from the book:
   ```bash
   uv run --no-project python foldsync.py bootstrap          # guesses roles from the book
   uv run --no-project python foldsync.py info --tree        # prints every account path
   ```
   Confirm with the user: which GnuCash accounts are the bank accounts and what bank name Fold
   reports for each (`fold_bank_name`), which accounts are the credit-card liabilities, and
   which income/expense accounts hold UPI-lite top-ups, miscellaneous spends, interest,
   cashback, misc receipts, reimbursements and freelance income. Optional `labels` override
   descriptions. Write the result to a temp file (absolute `book` path) and re-check `info --config
   <file>`: every role must print a GUID and the last line must say `unbalanced transactions: 0`.
   An already-resolved temp file from earlier in the session can simply be reused.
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
narration (one-off payments). Recurring labels live in the config block's `labels`; generic defaults:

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
an existing description string over inventing one; extend `labels` in the config block instead of
hardcoding new strings in the script.

Out of scope unless asked: card-side spending entries, invoices/receivables, mutual fund and
stock trades, and pre-existing sub-paise conversion differences.

## Recovery

- Every `apply` leaves `main.gnucash.bak-<timestamp>` next to the book.
- The book repo tracks the book, so `git -C <book's directory> diff --stat` shows the change and
  `git -C <book's directory> checkout -- main.gnucash` restores the last commit — `<book's directory>`
  being `D:/cash` on Windows, `~/Documents/cash` on macOS.
- If GnuCash was open while writing, close it and re-check `info` for unbalanced transactions
  before doing anything else.

## Config block

Read by `foldsync.py` from this file only when no `--config` is given, which is **never** what a sync
should rely on — the block here is the committed template. `foldsync.py` also accepts any `.md` file
carrying a `json fold-sync-config` fence, or a plain `.json` file.

Committed **neutral** — placeholders only, and it stays that way. To run:

1. Resolve the two banks: `mcp__fold__list_bank_accounts` gives each bank's `bank_name` + `masked_number`;
   `foldsync.py info --tree` (plus `bootstrap`'s guesses) gives the book's account paths.
2. Match them per bank, keep one as `checking` and one as `savings`, and point the remaining roles at
   the book accounts Fold's categories map onto — reuse the names the book already uses, don't invent
   accounts.
3. Put that object in a temp JSON file **outside the book repo and outside this skill directory** and
   pass it with `--config` on every call. Never write the resolved mapping back into `SKILL.md` and
   never add a side file to this directory — the user asked for this file to be left alone.

```json fold-sync-config
{
  "book": "D:/cash/main.gnucash",
  "accounts": {
    "checking": { "gnucash": "Assets/Banks/<bank>", "fold_bank_name": "<bank_name from Fold>" },
    "savings":  { "gnucash": "Assets/Banks/<bank>", "fold_bank_name": "<bank_name from Fold>" }
  },
  "roles": {
    "cc_card_a": "Liabilities/Credit Cards/<card>",
    "cc_card_b": "Liabilities/Credit Cards/<card>",
    "expense_upi_lite": "Expenses/<category>/Spend through UPI Lite",
    "expense_misc": "Expenses/<category>/Misc Payments",
    "income_interest": "Income/<category>/Interest Income",
    "income_cashback": "Income/<category>/Cashback",
    "income_misc": "Income/<category>/Misc Received",
    "income_reimbursement": "Income/<category>/Expense Reimbursements",
    "income_freelance": "Income/<category>/Freelance Revenue"
  },
  "labels": {}
}
```
